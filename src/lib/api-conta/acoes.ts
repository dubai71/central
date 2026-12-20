import "server-only";

/**
 * As ações da API da conta. Uma lista só, servida de dois jeitos:
 * REST em /api/conta/v1 e ferramentas MCP em /api/conta/mcp, com os mesmos
 * nomes e parâmetros. O accountId vem SEMPRE da chave; ids recebidos só
 * acham registros dentro da conta.
 */
import { z } from "zod";

import type { ChaveConta } from "@/generated/prisma/client";
import { decidirExecucao } from "@/lib/central/decidir";
import { decisoesPendentes, statusPedido } from "@/lib/central/dados";
import { DEPARTAMENTOS_CENTRAL, departamentoPorSlug } from "@/lib/central/departamentos";
import { codificarTicket, decodificarTicket, dispararChefe } from "@/lib/central/disparar";
import { entregaView, listarEntregas, obterEntrega } from "@/lib/central/entregas";
import { lerMes, listarExecucoes, totaisDoMes } from "@/lib/central/execucoes-painel";
import { centralLiberada } from "@/lib/central/liberacao";
import { versaoLocal } from "@/lib/atualizacoes";
import { marcarPasso } from "@/lib/config";
import { obterFicha, salvarFicha, type DadosFichaNegocio } from "@/lib/negocio/ficha";
import { prisma } from "@/lib/prisma";
import { entregarPedidoAgente, listarPedidosAgente, temChaveIA } from "@/lib/central/pedidos-agente";

import { escoposDe, type EscopoConta } from "./escopos";
import { envioAgenteSchema, gravarDoAgente } from "@/lib/redes/visao";

const numero = z.coerce.number().int().nonnegative().optional();
const numerosSchema = z.object({
  mes: z.string().regex(/^\d{4}-\d{2}$/, "mes no formato AAAA-MM"),
  /** Faturamento em reais (ex.: 18450.90). */
  receita: z.coerce.number().nonnegative().optional(),
  atendimentos: numero,
  cancelados: numero,
  faltas: numero,
  clientesAtivos: numero,
  clientesNovos: numero,
  clientesSumidos: numero,
  ateDia: z.coerce.number().int().min(1).max(31).optional(),
});

export class ErroConta extends Error {
  constructor(
    readonly status: number,
    readonly codigo: string,
    mensagem: string,
  ) {
    super(mensagem);
  }
}

export type ContextoConta = { accountId: string; chave: ChaveConta };

export type AcaoConta = {
  nome: string;
  descricao: string;
  /** "livre": qualquer chave válida. */
  escopo: EscopoConta | "livre";
  metodo: "GET" | "POST";
  /** Caminho depois de /api/conta/v1; `{id}` vira parâmetro. */
  caminho: string;
  /** Chama o modelo (conta no limite de pesadas). */
  pesada?: boolean;
  entrada: z.ZodObject;
  executar: (ctx: ContextoConta, args: Record<string, unknown>) => Promise<unknown>;
};

const SLUGS = DEPARTAMENTOS_CENTRAL.map((d) => d.slug) as [string, ...string[]];

/**
 * Entrada da ficha espelhando fichaNegocioSchema (src/lib/negocio/ficha.ts).
 * A entrada da ação precisa ser um ZodObject (o MCP gera o esquema JSON dela);
 * quem valida de verdade, com as regras completas, é salvarFicha.
 */
const fichaEntradaSchema = z.object({
  nomeNegocio: z.string().trim().min(1).max(120),
  cidade: z.string().trim().min(1).max(120),
  oQueVende: z.string().trim().min(1).max(4000),
  paraQuem: z.string().trim().min(1).max(4000),
  objetivo: z.enum(["MAIS_CLIENTES", "MAIS_VENDAS", "ORGANIZAR", "OUTRO"]),
  objetivoOutro: z.string().trim().max(240).nullish(),
  instagram: z.string().trim().max(300).nullish(),
  site: z.string().trim().max(300).nullish(),
  google: z.string().trim().max(300).nullish(),
  youtube: z.string().trim().max(300).nullish(),
  linkedin: z.string().trim().max(300).nullish(),
  x: z.string().trim().max(300).nullish(),
  comoFala: z.string().trim().max(4000).nullish(),
  naoQuer: z.string().trim().max(4000).nullish(),
  origem: z.enum(["MANUAL", "RASTRO"]).optional(),
});

/** A ficha como sai na API/MCP: sem id nem accountId, datas em ISO. */
function fichaView(f: Awaited<ReturnType<typeof obterFicha>>) {
  if (!f) return null;
  return {
    nomeNegocio: f.nomeNegocio,
    cidade: f.cidade,
    oQueVende: f.oQueVende,
    paraQuem: f.paraQuem,
    objetivo: f.objetivo,
    objetivoOutro: f.objetivoOutro,
    instagram: f.instagram,
    site: f.site,
    google: f.google,
    youtube: f.youtube,
    linkedin: f.linkedin,
    x: f.x,
    comoFala: f.comoFala,
    naoQuer: f.naoQuer,
    origem: f.origem,
    criadaEm: f.criadaEm.toISOString(),
    atualizadaEm: f.atualizadaEm.toISOString(),
  };
}

async function exigirLiberada(accountId: string) {
  if (!(await centralLiberada(accountId)))
    throw new ErroConta(402, "plano_necessario", "Escolha um plano para continuar: o teste da conta acabou.");
}

const DECISAO: Record<string, "APROVADA" | "PASSADA" | "AJUSTAR"> = {
  aprovar: "APROVADA",
  passar: "PASSADA",
  ajustar: "AJUSTAR",
};

export const ACOES_CONTA: AcaoConta[] = [
  {
    nome: "ler_conta",
    descricao: "Nome da conta, versão da Central, nome e escopos desta chave e a lista de ações que ela alcança. Comece por aqui.",
    escopo: "livre",
    metodo: "GET",
    caminho: "/",
    entrada: z.object({}),
    async executar({ accountId, chave }) {
      const conta = await prisma.account.findUnique({
        where: { id: accountId },
        select: { nome: true, fichaNegocio: { select: { nomeNegocio: true } } },
      });
      return {
        conta: conta?.fichaNegocio?.nomeNegocio || conta?.nome || null,
        versao: versaoLocal(),
        chave: { nome: chave.nome, escopos: escoposDe(chave) },
        acoes: ACOES_CONTA.filter((a) => podeUsar(chave, a)).map((a) => ({
          nome: a.nome,
          metodo: a.metodo,
          caminho: a.caminho,
          descricao: a.descricao,
        })),
      };
    },
  },
  {
    nome: "listar_decisoes",
    descricao: "Entregas dos chefes esperando a sua resposta (aprovar, passar ou ajustar), das mais antigas para as mais novas.",
    escopo: "leitura",
    metodo: "GET",
    caminho: "/decisoes",
    entrada: z.object({ limite: z.coerce.number().int().min(1).max(50).optional() }),
    async executar({ accountId }, a) {
      const { itens, total } = await decisoesPendentes(accountId, (a.limite as number | undefined) ?? 20);
      return { total, decisoes: itens };
    },
  },
  {
    nome: "decidir",
    descricao:
      "Responde uma decisão pendente pelo id: aprovar (produz a peça final), passar, ou ajustar com o que mudar. Sem chave de IA, aprovar/ajustar viram pedido ao agente externo.",
    escopo: "decisoes",
    metodo: "POST",
    caminho: "/decisoes/{id}",
    entrada: z.object({
      id: z.string().min(1).max(64),
      decisao: z.enum(["aprovar", "passar", "ajustar"]),
      ajuste: z.string().max(2000).optional(),
    }),
    async executar({ accountId }, a) {
      const escolha = DECISAO[a.decisao as string]!;
      const ajuste = String(a.ajuste ?? "").trim();
      if (escolha === "AJUSTAR" && ajuste.length < 3)
        throw new ErroConta(400, "parametros_invalidos", "ajuste: conte o que mudar.");
      // Ajustar/aprovar sem chave de IA vira pedido ao agente (decidir.ts).
      await exigirLiberada(accountId);
      const r = await decidirExecucao(accountId, String(a.id), escolha, ajuste);
      if (!r.decidida) throw new ErroConta(404, "nao_encontrada", "Essa decisão não está pendente nesta conta.");
      return { ok: true, decisao: a.decisao, producao: r.producao ?? null, destino: r.destino?.rotulo ?? null, mensagem: r.mensagem ?? null };
    },
  },
  {
    nome: "criar_decisao",
    descricao:
      "Entrega trabalho pronto, feito pelo agente fora da Central, direto em Decisões para o dono aprovar ou passar no painel. Não usa chave de IA. Nasce pendente: o agente não aprova a própria entrega.",
    escopo: "entregas",
    metodo: "POST",
    caminho: "/decisoes/criar",
    entrada: z.object({
      departamento: z.enum(SLUGS),
      titulo: z.string().trim().min(1).max(120),
      conteudo: z.string().trim().min(1).max(20000),
      pedido: z.string().trim().max(2000).optional(),
    }),
    async executar({ accountId, chave }, a) {
      const dep = departamentoPorSlug(String(a.departamento))!;
      const titulo = String(a.titulo).trim();
      const pedido = String(a.pedido ?? "").trim() || titulo;
      const agora = new Date();
      // A tela de Decisões lê o "Você pediu:" da entrada da execução pai
      // (pedidoDaEntrada em dados.ts), então a entrega nasce como no fluxo
      // dos chefes: pai CHEFE concluída com o pedido, filha SKILL pendente
      // com o conteúdo. Sem modelo nem provedor: quem trabalhou foi o agente.
      const decisao = await prisma.$transaction(async (tx) => {
        const pai = await tx.execucaoSkill.create({
          data: {
            accountId,
            departamento: dep.departamento,
            chefe: dep.chefe,
            tipo: "CHEFE",
            entrada: { pedido, imagens: 0, origem: "agente-mcp", agente: chave.nome },
            status: "CONCLUIDA",
            iniciadaEm: agora,
            concluidaEm: agora,
          },
          select: { id: true },
        });
        return tx.execucaoSkill.create({
          data: {
            accountId,
            departamento: dep.departamento,
            chefe: dep.chefe,
            tipo: "SKILL",
            execucaoPaiId: pai.id,
            entrada: { origem: "agente-mcp", agente: chave.nome, pedido },
            saida: String(a.conteudo),
            titulo,
            status: "CONCLUIDA",
            decisao: "PENDENTE",
            iniciadaEm: agora,
            concluidaEm: agora,
            modelo: null,
            provedor: null,
            tokensEntrada: 0,
            tokensSaida: 0,
            custoMicroUsd: 0,
          },
          select: { id: true, chefe: true, titulo: true },
        });
      });
      return { ok: true, id: decisao.id, chefe: decisao.chefe, departamento: dep.slug, titulo: decisao.titulo, decisao: "PENDENTE" };
    },
  },
  {
    nome: "listar_entregas",
    descricao: "Peças prontas que os chefes produziram, das mais novas para as mais antigas. Filtra por departamento.",
    escopo: "leitura",
    metodo: "GET",
    caminho: "/entregas",
    entrada: z.object({
      departamento: z.enum(SLUGS).optional(),
      limite: z.coerce.number().int().min(1).max(50).optional(),
    }),
    async executar({ accountId }, a) {
      const dep = a.departamento ? departamentoPorSlug(String(a.departamento)) : null;
      const itens = await listarEntregas(
        accountId,
        dep ? { departamento: dep.departamento } : {},
        (a.limite as number | undefined) ?? 20,
      );
      return {
        entregas: itens.map((e) => ({
          id: e.id,
          tipo: e.tipo,
          rede: e.rede,
          chefe: e.chefe,
          titulo: e.titulo,
          status: e.status,
          resumo: e.resumo,
          em: e.em,
        })),
      };
    },
  },
  {
    nome: "ler_entrega",
    descricao: "Uma entrega inteira pelo id: texto completo, fontes e situação.",
    escopo: "leitura",
    metodo: "GET",
    caminho: "/entregas/{id}",
    entrada: z.object({ id: z.string().min(1).max(64) }),
    async executar({ accountId }, a) {
      const e = await obterEntrega(accountId, String(a.id));
      if (!e) throw new ErroConta(404, "nao_encontrada", "Entrega não encontrada nesta conta.");
      const v = entregaView(e);
      return { ...v, conteudo: e.conteudo ?? null };
    },
  },
  {
    nome: "ler_execucoes",
    descricao: "Execuções dos chefes no mês (AAAA-MM): totais de custo, tokens, tempo e falhas, e as últimas 50 linhas.",
    escopo: "leitura",
    metodo: "GET",
    caminho: "/execucoes",
    entrada: z.object({ mes: z.string().regex(/^\d{4}-\d{2}$/).optional() }),
    async executar({ accountId }, a) {
      const mes = lerMes(a.mes as string | undefined);
      const [totais, linhas] = await Promise.all([
        totaisDoMes(accountId, { mes }),
        listarExecucoes(accountId, { mes }, 50),
      ]);
      // A saída inteira fica de fora (é longa); ler_entrega traz o texto das peças.
      return { mes, totais, execucoes: linhas.map((l) => ({ ...l, saida: undefined })) };
    },
  },
  {
    nome: "pedir_ao_chefe",
    descricao:
      "Pede trabalho ao chefe de um departamento (redes, vendas, estrategia) ou uma nova leitura (presenca, operacao). Com chave de IA roda o chefe interno; sem chave, registra pedido ao agente externo (listar_pedidos_agente). Devolve o ticket para status_pedido.",
    escopo: "pedidos",
    metodo: "POST",
    caminho: "/pedidos",
    pesada: true,
    entrada: z.object({
      departamento: z.enum(SLUGS),
      pedido: z.string().max(2000).optional(),
    }),
    async executar({ accountId }, a) {
      await exigirLiberada(accountId);
      const dep = departamentoPorSlug(String(a.departamento))!;
      const texto = String(a.pedido ?? "").trim();
      if (!dep.leitura && texto.length < 3)
        throw new ErroConta(400, "parametros_invalidos", "pedido: escreva o que você precisa.");
      const ticket = await dispararChefe(accountId, dep.chefe, texto);
      return { ticket: codificarTicket(ticket), chefe: dep.chefe, agente: !(await temChaveIA(accountId)) };
    },
  },
  {
    nome: "listar_pedidos_agente",
    descricao:
      "Pedidos pendentes ao agente externo (cliques nos chefes sem chave de IA): departamento, chefe, tipo, pedido e o contexto completo (ficha, números, redes e o extra do clique) para executar sem abrir o painel. Entregue com entregar_pedido.",
    escopo: "entregas",
    metodo: "GET",
    caminho: "/pedidos-agente",
    entrada: z.object({ limite: z.coerce.number().int().min(1).max(50).optional() }),
    async executar({ accountId }, a) {
      const pedidos = await listarPedidosAgente(accountId, (a.limite as number | undefined) ?? 20);
      return { total: pedidos.length, pedidos };
    },
  },
  {
    nome: "entregar_pedido",
    descricao:
      "Entrega um pedido pendente feito: cria a decisão pendente vinculada em Decisões para o dono aprovar ou passar, e marca o pedido concluído. O agente não aprova a própria entrega.",
    escopo: "entregas",
    metodo: "POST",
    caminho: "/pedidos-agente/{id}/entregar",
    entrada: z.object({
      id: z.string().min(1).max(64),
      titulo: z.string().trim().min(1).max(120),
      conteudo: z.string().trim().min(1).max(20000),
    }),
    async executar({ accountId, chave }, a) {
      const r = await entregarPedidoAgente(accountId, chave.nome, String(a.id), String(a.titulo), String(a.conteudo));
      if (!r) throw new ErroConta(404, "nao_encontrada", "Esse pedido não está pendente nesta conta.");
      return { ok: true, ...r, decisao: "PENDENTE" };
    },
  },
  {
    nome: "status_pedido",
    descricao: "Situação de um pedido pelo ticket: preparando, concluida (com o texto), pergunta ou falhou.",
    escopo: "leitura",
    metodo: "GET",
    caminho: "/pedidos/{ticket}",
    entrada: z.object({ ticket: z.string().min(8).max(400) }),
    async executar({ accountId }, a) {
      const t = ticketSchema.safeParse(decodificarTicket(String(a.ticket)));
      if (!t.success) throw new ErroConta(400, "parametros_invalidos", "ticket: inválido.");
      return statusPedido(accountId, t.data);
    },
  },
  // ------------------------------------------------------------------ agente: redes sem API oficial
  {
    nome: "enviar_rede",
    descricao:
      "Manda o que o seu agente leu de uma rede (sem API oficial): perfil, seguidores e os posts com as métricas públicas. Cada envio substitui o anterior daquela rede. A Central mostra tudo em Redes › Contas e os chefes usam nos trabalhos.",
    escopo: "redes",
    metodo: "POST",
    caminho: "/redes",
    entrada: envioAgenteSchema,
    async executar({ accountId, chave }, a) {
      const r = await gravarDoAgente(accountId, envioAgenteSchema.parse(a), chave.nome);
      return { ok: true, ...r };
    },
  },
  // ------------------------------------------------------------------ agente: números do mês
  {
    nome: "informar_numeros",
    descricao:
      "Informa os números de um mês (faturamento em reais, atendimentos ou vendas, cancelados, faltas, clientes ativos, novos e sumidos). O Gerente Rotina, o Conselho e o Negociador Trato leem daqui. Mandar de novo o mesmo mês atualiza.",
    escopo: "numeros",
    metodo: "POST",
    caminho: "/numeros",
    entrada: numerosSchema,
    async executar({ accountId }, a) {
      const d = numerosSchema.parse(a);
      const dados = {
        receitaCentavos: Math.round((d.receita ?? 0) * 100),
        atendimentos: d.atendimentos ?? 0,
        cancelados: d.cancelados ?? 0,
        faltas: d.faltas ?? 0,
        clientesAtivos: d.clientesAtivos ?? 0,
        clientesNovos: d.clientesNovos ?? 0,
        clientesSumidos: d.clientesSumidos ?? 0,
        ateDia: d.ateDia ?? 31,
      };
      await prisma.numeroMes.upsert({ where: { accountId_mes: { accountId, mes: d.mes } }, update: dados, create: { accountId, mes: d.mes, ...dados } });
      return { ok: true, mes: d.mes };
    },
  },
  {
    nome: "ler_numeros",
    descricao: "Os números dos últimos 12 meses informados.",
    escopo: "numeros",
    metodo: "GET",
    caminho: "/numeros",
    entrada: z.object({}),
    async executar({ accountId }) {
      const l = await prisma.numeroMes.findMany({ where: { accountId }, orderBy: { mes: "desc" }, take: 12 });
      return { meses: l.map((m) => ({ mes: m.mes, receita: m.receitaCentavos / 100, atendimentos: m.atendimentos, cancelados: m.cancelados, faltas: m.faltas, clientesAtivos: m.clientesAtivos, clientesNovos: m.clientesNovos, clientesSumidos: m.clientesSumidos, ateDia: m.ateDia })) };
    },
  },
  // ------------------------------------------------------------------ agente: ficha da empresa
  {
    nome: "ler_ficha",
    descricao: "A ficha da empresa desta conta (nome, cidade, o que vende, para quem, objetivo, redes, como fala e o que não quer), ou null se ainda não foi preenchida.",
    escopo: "ficha",
    metodo: "GET",
    caminho: "/ficha",
    entrada: z.object({}),
    async executar({ accountId }) {
      return { ficha: fichaView(await obterFicha(accountId)) };
    },
  },
  {
    nome: "preencher_ficha",
    descricao:
      "Preenche (ou atualiza) a ficha da empresa desta conta: a configuração inicial sem abrir o painel. Todos os chefes leem a ficha antes de trabalhar. Gravar também marca os passos do onboarding como vistos (IA e Buffer pulados de propósito continuam ligáveis depois em Conexões). Devolve a ficha salva.",
    escopo: "ficha",
    metodo: "POST",
    caminho: "/ficha",
    entrada: fichaEntradaSchema,
    async executar({ accountId }, a) {
      let ficha;
      try {
        ficha = await salvarFicha(accountId, a as DadosFichaNegocio);
      } catch (e) {
        if (e instanceof z.ZodError) {
          const i = e.issues[0];
          throw new ErroConta(400, "parametros_invalidos", `${i?.path.join(".") || "ficha"}: ${i?.message ?? "inválido"}`);
        }
        throw e;
      }
      // Configuração inicial feita pelo agente: o onboarding não precisa
      // cobrar os passos de novo. IA e Buffer ficam para ligar depois.
      for (const passo of ["visto.ia", "visto.negocio", "visto.buffer", "visto.pronto"]) await marcarPasso(passo);
      return { ok: true, ficha: fichaView(ficha) };
    },
  },
  // ------------------------------------------------------------------ agente: publicação
  {
    nome: "fila_de_publicacao",
    descricao:
      "Peças aprovadas com data no Cronograma que ainda não foram publicadas: rede, quando, o texto pronto e, no carrossel, os slides. Para o agente que publica sozinho (sem Buffer). Depois de publicar, use marcar_publicada.",
    escopo: "publicar",
    metodo: "GET",
    caminho: "/publicar",
    entrada: z.object({}),
    async executar({ accountId }) {
      const l = await prisma.entregaChefe.findMany({
        where: { accountId, etapa: { in: ["APROVADO", "PROGRAMADO"] }, programadaPara: { not: null }, publicadaEm: null },
        orderBy: { programadaPara: "asc" },
        take: 50,
        select: { id: true, rede: true, tipo: true, titulo: true, texto: true, conteudo: true, programadaPara: true, bufferId: true },
      });
      return {
        pecas: l.map((e) => ({
          id: e.id,
          rede: e.rede,
          tipo: e.tipo,
          titulo: e.titulo,
          quando: e.programadaPara?.toISOString() ?? null,
          vencida: !!e.programadaPara && e.programadaPara.getTime() <= Date.now(),
          naFilaDoBuffer: !!e.bufferId,
          texto: e.texto ?? "",
          slides: (e.conteudo as { slides?: unknown } | null)?.slides ?? null,
        })),
      };
    },
  },
  {
    nome: "marcar_publicada",
    descricao: "Marca uma peça como publicada, com o link do post (a peça vai para Publicados e a métrica dela passa a ser lida).",
    escopo: "publicar",
    metodo: "POST",
    caminho: "/publicar/{id}",
    entrada: z.object({ id: z.string().min(1).max(64), link: z.string().url().max(1000).optional(), publicadaEm: z.string().datetime().optional() }),
    async executar({ accountId }, a) {
      const e = await prisma.entregaChefe.findFirst({ where: { id: String(a.id), accountId }, select: { id: true, rede: true, texto: true } });
      if (!e) throw new ErroConta(404, "nao_encontrada", "Peça não encontrada nesta conta.");
      const em = a.publicadaEm ? new Date(String(a.publicadaEm)) : new Date();
      await prisma.entregaChefe.update({
        where: { id: e.id, accountId },
        data: {
          etapa: "PUBLICADO",
          publicadaEm: em,
          ...(a.link ? { vinculo: { rede: e.rede ?? "", id: String(a.link), link: String(a.link), data: em.toISOString(), texto: (e.texto ?? "").slice(0, 300), capa: null } } : {}),
        },
      });
      return { ok: true, id: e.id };
    },
  },
];

const ticketSchema = z.discriminatedUnion("tipo", [
  z.object({ tipo: z.literal("chefe"), execucaoId: z.string().min(1).max(64) }),
  z.object({ tipo: z.literal("leitura"), chefe: z.enum(["Gerente Rotina", "Inspetor Rastro"]), desde: z.number() }),
]);

export function acaoPorNome(nome: string): AcaoConta | undefined {
  return ACOES_CONTA.find((a) => a.nome === nome);
}

/** Acha a ação pelo método e caminho; devolve os parâmetros do caminho. */
export function acaoPorRota(metodo: string, partes: string[]): { acao: AcaoConta; params: Record<string, string> } | null {
  // Segmento literal ganha de parâmetro: POST /decisoes/criar é criar_decisao,
  // não decidir com id "criar".
  let melhor: { acao: AcaoConta; params: Record<string, string>; literais: number } | null = null;
  for (const acao of ACOES_CONTA) {
    if (acao.metodo !== metodo) continue;
    const molde = acao.caminho.split("/").filter(Boolean);
    if (molde.length !== partes.length) continue;
    const params: Record<string, string> = {};
    let literais = 0;
    const casa = molde.every((m, i) => {
      const p = /^\{(\w+)\}$/.exec(m);
      if (p) {
        params[p[1]!] = decodeURIComponent(partes[i]!);
        return true;
      }
      literais += 1;
      return m === partes[i];
    });
    if (casa && (!melhor || literais > melhor.literais)) melhor = { acao, params, literais };
  }
  return melhor ? { acao: melhor.acao, params: melhor.params } : null;
}

/**
 * Os seis escopos que existiam antes dos escopos "ficha" e "entregas". Uma
 * chave criada antes, com TODOS os seis (acesso total da época), também
 * alcança a ficha e as entregas: quem já tinha tudo não perde a configuração
 * inicial nem a entrega via agente por um escopo novo. Chave com menos que
 * isso continua precisando do escopo novo explícito.
 */
const ESCOPOS_LEGADOS: EscopoConta[] = ["leitura", "decisoes", "pedidos", "redes", "numeros", "publicar"];

export function podeUsar(chave: ChaveConta, acao: AcaoConta): boolean {
  if (acao.escopo === "livre") return true;
  const escopos = escoposDe(chave);
  if (escopos.includes(acao.escopo)) return true;
  return (acao.escopo === "ficha" || acao.escopo === "entregas") && ESCOPOS_LEGADOS.every((e) => escopos.includes(e));
}

/** Valida os argumentos com o esquema da ação; erro 400 com o primeiro problema. */
export function validar(acao: AcaoConta, bruto: unknown): Record<string, unknown> {
  const r = acao.entrada.safeParse(bruto ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new ErroConta(400, "parametros_invalidos", `${i?.path.join(".") || "entrada"}: ${i?.message ?? "inválido"}`);
  }
  return r.data as Record<string, unknown>;
}

/** Esquema JSON da entrada (para o MCP). */
export function esquemaJson(acao: AcaoConta): Record<string, unknown> {
  const s = z.toJSONSchema(acao.entrada, { io: "input" }) as Record<string, unknown>;
  delete s.$schema;
  return s;
}
