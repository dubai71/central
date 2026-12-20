import "server-only";

/**
 * Checagem de origem para rotas que mudam estado autenticadas por cookie.
 * O cookie de sessão é SameSite=None+Partitioned (para o embed no Space),
 * então estas rotas não contam só com o SameSite contra CSRF: se o pedido
 * traz Origin/Referer de outro host, recusa. Server actions já têm a
 * checagem de origem do próprio Next; a API/MCP usa Bearer, sem cookie.
 * Sem Origin nem Referer (cliente não-navegador) não bloqueia: CSRF de
 * navegador sempre manda Origin em POST/DELETE.
 */
export function origemConfiavel(req: Request): boolean {
  const origem = req.headers.get("origin") ?? req.headers.get("referer");
  if (!origem) return true;
  try {
    const hostOrigem = new URL(origem).host;
    const hostPedido = req.headers.get("host");
    if (hostPedido && hostOrigem === hostPedido) return true;
    const appUrl = process.env.APP_URL;
    return !!appUrl && hostOrigem === new URL(appUrl).host;
  } catch {
    return false;
  }
}
