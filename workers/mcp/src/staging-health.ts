const STAGING_API_ORIGIN = "https://api-staging.facturxapi.com";
const STAGING_WEB_ORIGIN = "https://staging.facturxapi.com";
const RELEASE_HEADER = "x-canonical-api-release-id";

export async function attestStagingApi(
  env: { FACTURX_BASE_URL: string; WEB_ORIGIN?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const headers = new Headers({ "Cache-Control": "no-store" });
  const unavailable = () => new Response(null, { status: 503, headers });
  if (env.FACTURX_BASE_URL !== STAGING_API_ORIGIN || env.WEB_ORIGIN !== STAGING_WEB_ORIGIN) {
    return unavailable();
  }

  try {
    const response = await fetchImpl(new URL("/meta", STAGING_API_ORIGIN), {
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    const release = response.headers.get(RELEASE_HEADER);
    if (!response.ok || !release || !/^[0-9a-f]{40}$/.test(release)) return unavailable();
    headers.set(RELEASE_HEADER, release);
    return new Response(null, { status: 204, headers });
  } catch {
    return unavailable();
  }
}
