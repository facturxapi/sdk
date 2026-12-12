import {
  type AgentConnectConfig,
  consentFieldsAcceptable,
  consentRedirect,
  exchangeCode,
  RETURN_PATH,
  returnParams,
  signConsentToken,
} from "./agent-connect.ts";
import { asApiError, facturxFetch, multipart } from "./api.ts";
import { SCOPES } from "./constants.ts";
import { isLoopbackRedirect, redirectAllowed } from "./redirects.ts";

export interface ConsentFacts {
  clientName: string;
  clientDomain?: string;
  redirectHost: string;
  redirectIsLoopback: boolean;
  scope: string[];
}

export interface AuthRequestLike {
  redirectUri: string;
  scope: string[];
  clientId: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
}

/** A loopback callback is a native client that cannot keep a secret: PKCE S256 or nothing. */
export function loopbackWithoutS256(request: AuthRequestLike): boolean {
  return isLoopbackRedirect(request.redirectUri) && (!request.codeChallenge || request.codeChallengeMethod !== "S256");
}

const PKCE_REQUIRED = "<p>Une application locale doit utiliser PKCE (méthode S256). Rien n'a été enregistré.</p>";

export interface OauthLike {
  parseAuthRequest(request: Request): Promise<AuthRequestLike>;
  describeConsent(request: AuthRequestLike): Promise<ConsentFacts>;
  beginConsent(request: AuthRequestLike): Promise<{ handle: string; headers: Headers }>;
  approveConsent(
    request: Request,
    handle: string,
    options?: { scope?: string[] },
  ): Promise<{ request: AuthRequestLike; headers: Headers }>;
  denyConsent(request: Request, handle: string): Promise<{ redirectTo: string; headers: Headers }>;
  beginUpstream(
    request: AuthRequestLike,
    options?: { data?: unknown; headers?: Headers },
  ): Promise<{ state: string; headers: Headers }>;
  finishUpstream(request: Request): Promise<{ request: AuthRequestLike; data?: unknown; headers: Headers }>;
  completeAuthorization(options: {
    request: AuthRequestLike;
    userId: string;
    metadata: Record<string, unknown>;
    scope: string[];
    props: { apiKey: string };
  }): Promise<{ redirectTo: string }>;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function scopeCaption(scope: string): string {
  if (scope === "mcp:read") {
    return "Vérifier une facture avant génération et expliquer une règle.";
  }
  if (scope === "mcp:write") {
    return "Produire un Factur-X et contrôler un fichier : ces appels peuvent décompter des factures traitées du quota de votre clé.";
  }
  return scope;
}

export function consentPage(details: ConsentFacts, handle: string, accountButton = false, mode?: AgentConnectConfig["mode"]): string {
  const name = escapeHtml(details.clientName);
  const origin = details.clientDomain
    ? `Publié par <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "Cette application s'est déclarée elle-même ; son nom n'est pas vérifié.";
  const scopes = details.scope
    .map((scope) => {
      const safe = escapeHtml(scope);
      const required = scope === "mcp:read" ? " checked disabled" : " checked";
      const hidden = scope === "mcp:read" ? `<input type="hidden" name="scope" value="${safe}">` : "";
      return `${hidden}<label><input type="checkbox" name="scope" value="${safe}"${required}> ${escapeHtml(mode && scope === "mcp:write" ? "Produire et contrôler un fichier Factur-X. Ces appels peuvent consommer le quota du compte." : scopeCaption(scope))}</label>`;
    })
    .join("");
  const account = accountButton
    ? `<p><button name="decision" value="facturx" formnovalidate>Se connecter avec mon compte FacturX</button></p>
  <p>Vous avez déjà un compte FacturX ? Autorisez ${name} en un clic : une clé dédiée est créée pour lui, sans rien copier. Ou collez une clé ci-dessous.</p>`
    : "";
  const loopback = details.redirectIsLoopback
    ? "<p><strong>Cet accès part vers une application sur cet ordinateur.</strong> Continuez seulement si vous venez de lancer la connexion.</p>"
    : "";
  if (mode && accountButton) {
    const manual = mode === "primary" ? `<details><summary>Utiliser une clé API à la place</summary>
      <label>Clé API FacturX <input type="password" name="api_key" autocomplete="off" required></label>
      <button name="decision" value="approve">Autoriser avec cette clé</button></details>` : "";
    return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connecter FacturX à ${name}</title>
<style>
*{box-sizing:border-box}body{background:#f7f9fc;color:#18253d;font:1rem/1.5 system-ui,sans-serif;margin:0}
main{max-width:34rem;margin:5vh auto;padding:1.75rem;background:white;border:1px solid #dfe5ec;border-radius:1rem;overflow-wrap:anywhere}
h1{font-size:1.5rem;line-height:1.25;margin:0}p{margin:.85rem 0}label{display:flex;gap:.6rem;align-items:baseline;margin:.65rem 0}
fieldset{border:0;border-top:1px solid #dfe5ec;padding:1rem 0;margin:0}legend{font-weight:600;padding-right:1rem}
button,input[type=password]{font:inherit;width:100%;padding:.75rem;border-radius:.5rem;border:1px solid #cbd5e1}
button,summary{cursor:pointer}button{background:white;color:inherit;font-weight:600;margin:.25rem 0}
button[value=facturx]{background:#184ec6;color:white;border-color:#184ec6}details{margin-top:1rem}
@media(max-width:36rem){main{margin:0;border:0;border-radius:0;padding:1.25rem}}
</style></head><body><main>
<h1>Connecter FacturX à <bdi>${name}</bdi></h1>
<p>${origin} L’accès sera envoyé à <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${loopback}
<form method="post"><input type="hidden" name="handle" value="${escapeHtml(handle)}">
<fieldset><legend>Accès demandés</legend>${scopes}</fieldset>
<p>Vous confirmerez votre accord sur FacturX. Aucune clé à copier.</p>
<button name="decision" value="facturx" formnovalidate>Se connecter avec mon compte FacturX</button>
<button name="decision" value="deny" formnovalidate>Refuser</button>
${manual}</form></main></body></html>`;
  }
  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connecter FacturX à ${name}</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:32rem;margin:1.5rem auto;padding:0 1rem;line-height:1.45}
  label{display:block;margin:.5rem 0}
  input[type="password"],button{display:block;width:100%;box-sizing:border-box;font:inherit}
  button+button{margin-top:.5rem}
</style>
</head>
<body>
<h1>Connecter FacturX à ${name}</h1>
<p>${name} pourra utiliser votre clé API FacturX pour vérifier, expliquer et produire des factures Factur-X depuis la conversation. ${origin} L'accès sera envoyé à <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${loopback}
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  ${account}
  <label>Votre clé API FacturX <input type="password" name="api_key" autocomplete="off" required></label>
  <p>Pas encore de clé ? <a href="https://facturxapi.com/api-key">Créez-en une sur facturxapi.com/api-key</a>.</p>
  <div>${scopes}</div>
  <p>Ces autorisations limitent ce que ${name} peut faire avec votre clé ; elles ne changent pas son quota.</p>
  <p>Votre clé est chiffrée avec cette autorisation ; elle n'apparaît jamais dans une adresse web.</p>
  <p><button name="decision" value="approve">Autoriser</button> <button name="decision" value="deny">Refuser</button></p>
</form>
</body>
</html>`;
}

export async function probeKey(
  baseUrl: string,
  apiKey: string,
  fetchImpl?: typeof fetch,
): Promise<"ok" | "invalid" | "unavailable"> {
  try {
    const idempotencyKey = crypto.randomUUID();
    const { body, contentType } = await multipart(
      { output: "facturx_pdfa3", validation_target: "en16931", invoice_data: "{}" },
      null,
      idempotencyKey,
    );
    const result = await facturxFetch({
      baseUrl,
      apiKey,
      method: "POST",
      path: "/api/v1/convert?dry_run=true",
      body,
      contentType,
      idempotencyKey,
      fetchImpl,
    });
    if (result.status === 401) return "invalid";
    const error = asApiError(result, idempotencyKey, apiKey);
    if (!error) return "ok";
    if (error.status === 422 || error.status === 400) return "ok";
    if (error.code === "invalid_api_key") return "invalid";
    return "unavailable";
  } catch {
    return "unavailable";
  }
}

function page(body: string, status: number, headers?: Headers): Response {
  const responseHeaders = headers ?? new Headers();
  responseHeaders.set("Content-Type", "text/html; charset=utf-8");
  responseHeaders.set("Cache-Control", "no-store");
  responseHeaders.set("X-Frame-Options", "DENY");
  return new Response(body, { status, headers: responseHeaders });
}

export async function handleAuthorize(
  request: Request,
  oauth: OauthLike,
  baseUrl: string,
  fetchImpl?: typeof fetch,
  agentConnect?: AgentConnectConfig | null,
  errorRedirect?: (request: AuthRequestLike, error: "access_denied") => string,
): Promise<Response> {
  const url = new URL(request.url);
  if (agentConnect?.mode === "only" && url.searchParams.has("api_key")) {
    return page("<p>Utilisez votre compte FacturX.</p>", 400);
  }
  if (url.pathname === RETURN_PATH) {
    return handleReturn(request, url, oauth, baseUrl, agentConnect ?? null, fetchImpl, errorRedirect);
  }
  if (url.pathname !== "/authorize") {
    return new Response("FacturX MCP. The connector is /mcp. The API key is never put in a URL.", {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  if (request.method === "GET") {
    const auth = await oauth.parseAuthRequest(request);
    if (!redirectAllowed(auth.redirectUri)) {
      return page("<p>Cette adresse de retour n'est pas celle de Claude, de ChatGPT ni d'une application locale.</p>", 400);
    }
    if (loopbackWithoutS256(auth)) return page(PKCE_REQUIRED, 400);
    const details = await oauth.describeConsent(auth);
    const consent = await oauth.beginConsent(auth);
    if (agentConnect?.mode) console.info("agent_connection.page");
    return page(consentPage(details, consent.handle, Boolean(agentConnect), agentConnect?.mode), 200, consent.headers);
  }
  if (request.method !== "POST") return page("<p>Méthode refusée.</p>", 405);
  const form = await request.formData();
  if (agentConnect?.mode === "only" && (form.has("api_key") || form.get("decision") === "approve")) {
    return page("<p>Utilisez votre compte FacturX.</p>", 400);
  }
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") === "facturx") {
    if (agentConnect?.mode) console.info("agent_connection.account");
    return startAccountConnect(request, form, handle, oauth, agentConnect ?? null);
  }
  if (form.get("decision") !== "approve") {
    if (agentConnect?.mode) console.info("agent_connection.denied");
    const denied = await oauth.denyConsent(request, handle);
    const headers = denied.headers;
    headers.set("Location", denied.redirectTo);
    return new Response(null, { status: 302, headers });
  }
  const apiKey = String(form.get("api_key") ?? "");
  if (!apiKey || url.searchParams.has("api_key")) {
    return page("<p>La clé se poste dans le formulaire, jamais dans l'URL. Rien n'a été enregistré.</p>", 400);
  }
  const verdict = await probeKey(baseUrl, apiKey, fetchImpl);
  if (verdict !== "ok") {
    const sentence =
      verdict === "invalid"
        ? "Cette clé est refusée. Elle n'a pas été enregistrée."
        : "La clé n'a pas pu être vérifiée. Elle n'a pas été enregistrée.";
    const html = `<p>${sentence}</p>`;
    if (html.includes(apiKey)) throw new Error("refusing to render a page that echoes the key");
    return page(html, 400);
  }
  const granted = form
    .getAll("scope")
    .map(String)
    .filter((scope) => (SCOPES as readonly string[]).includes(scope));
  if (!granted.includes("mcp:read")) {
    return page("<p>La portée mcp:read est requise. Rien n'a été enregistré.</p>", 400);
  }
  const approved = await oauth.approveConsent(request, handle, { scope: granted });
  if (!redirectAllowed(approved.request.redirectUri)) {
    return page("<p>Cette adresse de retour n'est pas celle de Claude, de ChatGPT ni d'une application locale.</p>", 400);
  }
  if (loopbackWithoutS256(approved.request)) return page(PKCE_REQUIRED, 400);
  if (!approved.request.scope.includes("mcp:read")) {
    return page("<p>Le client doit demander mcp:read. Rien n'a été enregistré.</p>", 400);
  }
  // userId is stored in the clear by the OAuth library. It must not be the key or its hash.
  const userId = crypto.randomUUID();
  const completed = await oauth.completeAuthorization({
    request: approved.request,
    userId,
    metadata: {},
    scope: granted.filter((scope) => approved.request.scope.includes(scope)),
    props: { apiKey },
  });
  if (completed.redirectTo.includes(apiKey) || completed.redirectTo.includes(encodeURIComponent(apiKey))) {
    throw new Error("refusing a redirect that echoes the key");
  }
  approved.headers.set("Location", completed.redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

const RESTART = "<p>La connexion n'a pas abouti. Relancez-la depuis votre agent. Aucune clé n'a été créée.</p>";

function grantedScopes(form: FormData): string[] {
  return form
    .getAll("scope")
    .map(String)
    .filter((scope) => (SCOPES as readonly string[]).includes(scope));
}

/** « Se connecter avec mon compte FacturX »: approve, bind the flow to this browser, send it to facturxapi.com. */
async function startAccountConnect(
  request: Request,
  form: FormData,
  handle: string,
  oauth: OauthLike,
  config: AgentConnectConfig | null,
): Promise<Response> {
  if (!config) return page("<p>Cette option n'est pas disponible. Collez une clé API.</p>", 400);
  const granted = grantedScopes(form);
  if (!granted.includes("mcp:read")) {
    return page("<p>La portée mcp:read est requise. Rien n'a été enregistré.</p>", 400);
  }
  const approved = await oauth.approveConsent(request, handle, { scope: granted });
  if (!redirectAllowed(approved.request.redirectUri)) {
    return page("<p>Cette adresse de retour n'est pas celle de Claude, de ChatGPT ni d'une application locale.</p>", 400);
  }
  if (loopbackWithoutS256(approved.request)) return page(PKCE_REQUIRED, 400);
  if (!approved.request.scope.includes("mcp:read")) {
    return page("<p>Le client doit demander mcp:read. Rien n'a été enregistré.</p>", 400);
  }
  const scope = granted.filter((name) => approved.request.scope.includes(name));
  const redirectHost = new URL(approved.request.redirectUri).host;
  if (!consentFieldsAcceptable(approved.request.clientId, redirectHost)) {
    // Checked before anything is bound to the browser: the API would refuse these identifiers.
    if (config.mode) return page("<p>Cette application ne peut pas utiliser la connexion par compte.</p>", 400);
    return page("<p>Cette application ne peut pas utiliser la connexion par compte. Collez une clé API.</p>", 400);
  }
  const details = await oauth.describeConsent(approved.request);
  // S1: the library stores the request under a fresh state and binds it to this browser (__Host- cookie).
  const upstream = await oauth.beginUpstream(approved.request, { data: { scope }, headers: approved.headers });
  // S2: everything the page shows comes from this signed token, never from URL parameters.
  const token = await signConsentToken(
    {
      state: upstream.state,
      clientId: approved.request.clientId,
      clientName: details.clientName,
      redirectHost,
      scopes: scope,
    },
    config.signingSecret,
  );
  upstream.headers.set("Location", consentRedirect(config, token));
  upstream.headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 303, headers: upstream.headers });
}

/** The fixed return from facturxapi.com: this browser only (S1), then the server-to-server exchange (S5). */
async function handleReturn(
  request: Request,
  url: URL,
  oauth: OauthLike,
  baseUrl: string,
  config: AgentConnectConfig | null,
  fetchImpl?: typeof fetch,
  errorRedirect?: (request: AuthRequestLike, error: "access_denied") => string,
): Promise<Response> {
  if (!config || request.method !== "GET") return page(RESTART, 400);
  const params = returnParams(url);
  const denied = config.mode && url.searchParams.get("error") === "access_denied"
    && url.searchParams.get("state") && !url.searchParams.has("code");
  if (url.searchParams.has("error") ? !denied : !params) return page(RESTART, 400);
  let finished: Awaited<ReturnType<OauthLike["finishUpstream"]>>;
  try {
    // Refuses a browser without this flow's cookie BEFORE anything else: the code is then never exchanged,
    // and the API, which creates the key at the exchange only, creates none.
    finished = await oauth.finishUpstream(request);
  } catch {
    if (config.mode) console.info("agent_connection.return_rejected");
    return page(RESTART, 400);
  }
  if (!redirectAllowed(finished.request.redirectUri) || loopbackWithoutS256(finished.request)) {
    return page(RESTART, 400, finished.headers);
  }
  if (denied && errorRedirect) {
    // approveConsent already consumed the original handle. Only finishUpstream can restore the client request.
    finished.headers.set("Location", errorRedirect(finished.request, "access_denied"));
    console.info("agent_connection.denied");
    return new Response(null, { status: 302, headers: finished.headers });
  }
  if (!params) return page(RESTART, 400, finished.headers);
  const exchanged = await exchangeCode(baseUrl, config, params, fetchImpl);
  const retry = "<p>La connexion n’a pas abouti. Relancez-la depuis votre agent dans le même navigateur.</p>";
  if (config.mode) console.info("agent_connection.exchange", exchanged.ok ? 200 : exchanged.status);
  if (!exchanged.ok) {
    if (config.mode && exchanged.status === 409) {
      return page("<p>La liste de vos connexions a changé. Relancez la connexion depuis votre agent et vérifiez celle à remplacer.</p>", 409, finished.headers);
    }
    return page(retry, 400, finished.headers);
  }
  const apiKey = exchanged.apiKey;
  const stored = (finished.data ?? {}) as { scope?: unknown };
  // Scopes: what the user granted here, the client asked for, AND the API recorded for this key (IMPL-3).
  const scope = (Array.isArray(stored.scope) ? stored.scope.map(String) : []).filter(
    (name) =>
      (SCOPES as readonly string[]).includes(name) &&
      finished.request.scope.includes(name) &&
      exchanged.scopes.includes(name),
  );
  if (!scope.includes("mcp:read")) return page(retry, 400, finished.headers);
  // userId is stored in the clear by the OAuth library. It must not be the key or its hash.
  let completed: { redirectTo: string };
  try {
    completed = await oauth.completeAuthorization({
      request: finished.request,
      userId: crypto.randomUUID(),
      metadata: config.mode ? { api_key_id: exchanged.apiKeyId } : {},
      scope,
      props: { apiKey },
    });
  } catch {
    // The single-use code is spent. Reconnecting replaces the same dedicated credential.
    return page(retry, 502, finished.headers);
  }
  if (completed.redirectTo.includes(apiKey) || completed.redirectTo.includes(encodeURIComponent(apiKey))) {
    throw new Error("refusing a redirect that echoes the key");
  }
  finished.headers.set("Location", completed.redirectTo);
  return new Response(null, { status: 302, headers: finished.headers });
}
