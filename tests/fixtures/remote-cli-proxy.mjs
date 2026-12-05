// In-memory fake of the CLIProxyAPI Management API endpoints used by lib/cli-proxy-auth.ts.
export const REMOTE = { baseUrl: "https://cpa.example.test", managementKey: "mgt-secret-key" };

/**
 * @param {object} options
 * @param {Record<string, object>} [options.files] auth file name -> document (mutable for token rotation)
 * @param {object[]} [options.entries] explicit auth-files list entries (defaults to one per file)
 * @param {string[]} [options.failDownloads] names whose download returns HTTP 500
 * @param {number} [options.listStatus] force a status for the list endpoint
 * @param {(input: string, init: RequestInit) => Promise<Response>} [options.upstream] handler for non-management URLs
 * @param {string} [options.managementKey] key the fake server accepts (defaults to REMOTE.managementKey)
 */
export function remoteCliProxyFetch({
  files = {},
  entries,
  failDownloads = [],
  listStatus = 200,
  upstream,
  managementKey = REMOTE.managementKey,
} = {}) {
  const calls = { list: 0, downloads: [], upstream: [], inits: [] };
  const authorized = (init) => init?.headers?.authorization === `Bearer ${managementKey}`;

  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    const path = `${url.origin}${url.pathname}`;
    if (path === `${REMOTE.baseUrl}/v0/management/auth-files`) {
      calls.list++;
      calls.inits.push(init);
      if (!authorized(init)) return Response.json({ error: "invalid management key" }, { status: 401 });
      if (listStatus !== 200) return new Response("error", { status: listStatus });
      const list = entries ?? Object.entries(files).map(([name, doc]) => ({
        name,
        type: doc.type,
        provider: doc.type,
        disabled: doc.disabled === true,
        unavailable: false,
      }));
      return Response.json({ files: list });
    }
    if (path === `${REMOTE.baseUrl}/v0/management/auth-files/download`) {
      const name = url.searchParams.get("name");
      calls.downloads.push(name);
      calls.inits.push(init);
      if (!authorized(init)) return Response.json({ error: "invalid management key" }, { status: 401 });
      if (failDownloads.includes(name)) return new Response("boom", { status: 500 });
      if (!Object.hasOwn(files, name)) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(files[name]), { headers: { "content-type": "application/json" } });
    }
    calls.upstream.push({ url: String(input), init });
    if (upstream) return upstream(String(input), init);
    throw new Error(`unexpected request to ${String(input)}`);
  };

  return { fetchImpl, calls, files };
}
