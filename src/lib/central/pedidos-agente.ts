/**
 * Modo agente MCP: sem chave de IA da conta, os cliques dos chefes não caem
 * no modal de conexão — viram pedidos pendentes para o agente externo
 * (conectado via MCP/API), que executa fora da Central e entrega em
 * Decisões para o dono aprovar. Com chave conectada, nada muda aqui: os
 * chefes internos rodam como sempre.
 *
 * Sem tabela nova: o pedido é uma ExecucaoSkill CHEFE em NA_FILA com
 * acao = "pedido-agente-mcp" e o contexto inteiro na entrada (ficha,
 * números, redes e o extra do clique), para o agente executar sem abrir
 * o painel. Entregar cria a filha SKILL concluída/pendente (a decisão),
 * como no fluxo dos chefes e do criar_decisao.
 *
 * SEGURANÇA: accountId sempre da sessão ou da chave; ids só acham
 * registros dentro da conta.
 */
import "server-only";

import type { Departamento, Prisma } from "@/generated/prisma/client";
import { temChaveConectada } from "@/lib/ia/credencial";
import { obterFicha } from "@/lib/negocio/ficha";
import { prisma } from "@/lib/prisma";

export const ACAO_PEDIDO_AGENTE = "pedido-agente-mcp";

export const MENSAGEM_PEDIDO_AGENTE =
  "Pedido enviado ao seu agente (Mu$k via MCP) — a entrega cai em Decisões para você aprovar.";

export type TipoPedidoAgente =
  | "leitura"
  | "pedido-livre"
  | "skill"
  | "ajuste"
  | "producao"
  | "norte"
  | "ficha-contexto"
  | "imagem";

/** A conta tem chave de IA validada (modo chefe interno)? */
export async function temChaveIA(accountId: string): Promise<boolean> {
  return temChaveConectada(accountId);
}

function cortarJson(valor: unknown, max: number): unknown {
  const s = JSON.stringify(valor ?? null);
  if (s.length <= max) return valor ?? null;
  return { truncado: true, texto: s.slice(0, max) };
}

/**
 * O contexto que o chefe usaria, já na Central: ficha, últimos números e
 * as redes armazenadas (perfil + posts recentes). Limitado para a entrada
 * da execução não virar um despejo sem fim.
 */
export async function contextoDaConta(accountId: string): Promise<Record<string, unknown>> {
  const [ficha, numeros, redes] = await Promise.all([
    obterFicha(accountId),
    prisma.numeroMes.findMany({ where: { accountId }, orderBy: { mes: "desc" }, take: 6 }),
    prisma.dadoRede.findMany({ where: { accountId }, orderBy: { atualizadoEm: "desc" } }),
  ]);
  return {
    ficha: ficha
      ? {
          nomeNegocio: ficha.nomeNegocio,
          cidade: ficha.cidade,
          oQueVende: ficha.oQueVende,
          paraQuem: ficha.paraQuem,
          objetivo: ficha.objetivo,
          objetivoOutro: ficha.objetivoOutro,
          instagram: ficha.instagram,
          site: ficha.site,
          google: ficha.google,
          youtube: ficha.youtube,
          linkedin: ficha.linkedin,
          x: ficha.x,
          comoFala: ficha.comoFala,
          naoQuer: ficha.naoQuer,
        }
      : null,
    numeros: numeros.map((m) => ({
      mes: m.mes,
      receita: m.receitaCentavos / 100,
      atendimentos: m.atendimentos,
      cancelados: m.cancelados,
      faltas: m.faltas,
      clientesAtivos: m.clientesAtivos,
      clientesNovos: m.clientesNovos,
      clientesSumidos: m.clientesSumidos,
      ateDia: m.ateDia,
    })),
    redes: redes.map((r) => ({
      rede: r.rede,
      perfil: cortarJson(r.perfil, 3000),
      posts: cortarJson(Array.isArray(r.posts) ? r.posts.slice(0, 12) : r.posts, 12000),
      atualizadoEm: r.atualizadoEm.toISOString(),
    })),
  };
}

export type NovoPedidoAgente = {
  accountId: string;
  departamento: Departamento;
  chefe: string;
  tipo: TipoPedidoAgente;
  /** O pedido em texto claro: é o "Você pediu:" da decisão entregue. */
  pedido: string;
  repositorio?: string | null;
  skill?: string | null;
  execucaoPaiId?: string | null;
  /** Extra do clique: texto colado, trabalho anterior/aprovado, entregaId… */
  contextoExtra?: Record<string, unknown>;
};

/** Registra o pedido pendente ao agente externo. Devolve o id do pedido. */
export async function registrarPedidoAgente(p: NovoPedidoAgente): Promise<{ id: string }> {
  if (p.execucaoPaiId) {
    const pai = await prisma.execucaoSkill.findFirst({
      where: { id: p.execucaoPaiId, accountId: p.accountId },
      select: { id: true },
    });
    if (!pai) throw new Error("Execução pai não encontrada para este negócio.");
  }
  const contexto = { ...(await contextoDaConta(p.accountId)), ...(p.contextoExtra ?? {}) };
  const exec = await prisma.execucaoSkill.create({
    data: {
      accountId: p.accountId,
      departamento: p.departamento,
      chefe: p.chefe,
      tipo: "CHEFE",
      repositorio: p.repositorio ?? null,
      skill: p.skill ?? null,
      execucaoPaiId: p.execucaoPaiId ?? null,
      entrada: {
        pedido: p.pedido.slice(0, 20000),
        imagens: 0,
        origem: "pedido-agente-mcp",
        acao: ACAO_PEDIDO_AGENTE,
        tipoPedido: p.tipo,
        contexto: cortarJson(contexto, 60000),
      } as Prisma.InputJsonValue,
      acao: ACAO_PEDIDO_AGENTE,
      titulo: p.pedido.replace(/\s+/g, " ").trim().slice(0, 120) || null,
      status: "NA_FILA",
    },
    select: { id: true },
  });
  return exec;
}

type EntradaPedido = {
  pedido?: unknown;
  tipoPedido?: unknown;
  contexto?: unknown;
};

function pedidoView(e: {
  id: string;
  departamento: Departamento;
  chefe: string;
  repositorio: string | null;
  skill: string | null;
  entrada: unknown;
  criadaEm: Date;
}) {
  const entrada = (e.entrada ?? {}) as EntradaPedido;
  return {
    id: e.id,
    departamento: e.departamento,
    chefe: e.chefe,
    tipo: typeof entrada.tipoPedido === "string" ? entrada.tipoPedido : "pedido-livre",
    pedido: typeof entrada.pedido === "string" ? entrada.pedido : "",
    repositorio: e.repositorio,
    skill: e.skill,
    contexto: entrada.contexto ?? null,
    criadoEm: e.criadaEm.toISOString(),
  };
}

/** Pedidos pendentes ao agente, dos mais antigos para os mais novos. */
export async function listarPedidosAgente(accountId: string, limite = 20) {
  const linhas = await prisma.execucaoSkill.findMany({
    where: { accountId, tipo: "CHEFE", status: "NA_FILA", acao: ACAO_PEDIDO_AGENTE },
    orderBy: { criadaEm: "asc" },
    take: Math.min(Math.max(1, limite), 50),
    select: {
      id: true,
      departamento: true,
      chefe: true,
      repositorio: true,
      skill: true,
      entrada: true,
      criadaEm: true,
    },
  });
  return linhas.map(pedidoView);
}

/**
 * O agente entrega o pedido feito: cria a decisão pendente vinculada
 * (filha SKILL concluída) e marca o pedido concluído. Se o pedido tinha
 * entregaId no contexto (peça do Estúdio), a peça recebe o texto e fica
 * pronta em revisão. Devolve null se o pedido não está pendente na conta.
 */
export async function entregarPedidoAgente(
  accountId: string,
  agente: string,
  pedidoId: string,
  titulo: string,
  conteudo: string,
): Promise<{ id: string; pedidoId: string; chefe: string; titulo: string } | null> {
  const agora = new Date();
  return prisma.$transaction(async (tx) => {
    const pedido = await tx.execucaoSkill.findFirst({
      where: { id: pedidoId.slice(0, 64), accountId, tipo: "CHEFE", status: "NA_FILA", acao: ACAO_PEDIDO_AGENTE },
      select: { id: true, departamento: true, chefe: true, repositorio: true, skill: true, entrada: true },
    });
    if (!pedido) return null;
    const entrada = (pedido.entrada ?? {}) as EntradaPedido & { contexto?: { entregaId?: unknown } };
    const textoPedido = typeof entrada.pedido === "string" ? entrada.pedido : titulo;

    // Fecha o pedido primeiro (updateMany com status: outra entrega
    // simultânea perde a corrida e não duplica a decisão).
    const { count } = await tx.execucaoSkill.updateMany({
      where: { id: pedido.id, accountId, status: "NA_FILA" },
      data: {
        status: "CONCLUIDA",
        iniciadaEm: agora,
        concluidaEm: agora,
        saida: JSON.stringify({ acao: "entregue-agente", agente }),
      },
    });
    if (count === 0) return null;

    const decisao = await tx.execucaoSkill.create({
      data: {
        accountId,
        departamento: pedido.departamento,
        chefe: pedido.chefe,
        tipo: "SKILL",
        repositorio: pedido.repositorio,
        skill: pedido.skill,
        execucaoPaiId: pedido.id,
        entrada: { origem: "agente-mcp", agente, pedido: textoPedido, pedidoAgenteId: pedido.id },
        saida: conteudo,
        titulo: titulo.slice(0, 120),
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

    const entregaId = typeof entrada.contexto?.entregaId === "string" ? entrada.contexto.entregaId : null;
    if (entregaId) {
      await tx.entregaChefe.updateMany({
        where: { id: entregaId.slice(0, 64), accountId },
        data: {
          status: "PRONTA",
          producaoEtapa: null,
          producaoPrazo: null,
          erro: null,
          texto: conteudo,
          etapa: "EM_REVISAO",
        },
      });
    }
    return { id: decisao.id, pedidoId: pedido.id, chefe: decisao.chefe, titulo: decisao.titulo ?? titulo };
  });
}
