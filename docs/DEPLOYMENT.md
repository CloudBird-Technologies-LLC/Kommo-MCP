# Deployment (Docker, Easypanel, Coolify…)

The repository ships a production `Dockerfile` and a `docker-compose.yml`. Any platform that builds or runs Docker images works the same way: Easypanel, Coolify, Dokploy, CapRover, Railway, Render, Portainer or a plain server.

**No account is configured on the server.** Agents send their Kommo subdomain and token with each request, so a fresh deployment already serves any Kommo account. The server only decides *who* may use it, with **access keys created on the server itself** (admin page or container console).

After deploying, continue with the [step-by-step guide](USAGE.md): access keys, Kommo token, messaging and n8n.

## What the container needs

| Item | Value |
|---|---|
| Port | `3000` (the panel's proxy routes your domain to it, with HTTPS) |
| Replicas | **Exactly 1.** The message queue, locks and limiters live in memory |
| Volume at `/app/data` | **Recommended.** Holds the access keys (`access-keys.json`, hashes only) and the audit log. Without it, keys are lost on every redeploy |
| `ADMIN_TOKEN` | **Recommended.** 24+ random characters: the password of the admin page `/admin`, where you create access keys |
| `PUBLIC_URL` + `OAUTH_SECRET` | Only for claude.ai / Claude Desktop connectors and `codex mcp login` (OAuth) |

The image already sets `HOST=0.0.0.0`, `PORT=3000`, `TRUST_PROXY=1`, `NODE_ENV=production` and `ACCESS_KEYS_FILE=/app/data/access-keys.json`. It runs as the unprivileged `node` user, has a built-in `HEALTHCHECK` on `/health`, and contains **no secrets**: `.env`, `tenants.json`, `data/` and `workflows/` are excluded by `.dockerignore`.

## 1. Generate the secrets (anywhere)

`ADMIN_TOKEN`, and `OAUTH_SECRET` if you use OAuth, are random strings. Generate each one with:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Keep `OAUTH_SECRET` **stable**: it seals the OAuth tokens, so changing it disconnects every OAuth client.

## 2. Easypanel (recommended)

1. **Create** a project, then **+ Service → App**.
2. **Source:** GitHub (your fork or private copy of this repository, branch `main`, build path `/`). Or *Docker Image* if you push the image to a registry yourself.
3. **Build:** choose **Dockerfile** (file `Dockerfile`). Do not use Nixpacks or Buildpacks.
4. **Environment:**

   ```env
   ADMIN_TOKEN=…(24+ random characters)
   PUBLIC_URL=https://mcp.example.com
   OAUTH_SECRET=…(32+ random characters)
   ```

   All of them are optional. Every other variable in [.env.example](../.env.example) is optional too.
5. **Domains:** add `mcp.example.com` with HTTPS, and set the proxy (container) port to **3000**.
6. **Mounts:** a **Volume** named `data` with the mount path **`/app/data`** (keeps the access keys and the audit log).
7. **Deploy.** The logs show `MCP HTTP listening … "admin":"/admin"`. Then open `https://mcp.example.com/health`.
8. **Create the access keys** (see [Access keys](#access-keys) below): open `https://mcp.example.com/admin`, log in with `ADMIN_TOKEN` and create one key per agent or workflow. Until the first key exists, *any valid Kommo token* can use the server (the logs warn about it).

Keep the app at **1 replica** (Easypanel's default).

## 3. Coolify

**Dockerfile build pack:**
1. **+ New → Public/Private Repository**, pick the repository and branch, build pack **Dockerfile**.
2. **Ports Exposes:** `3000`. **Domains:** `https://mcp.example.com`.
3. **Environment Variables:** the same as in Easypanel (`ADMIN_TOKEN`, `PUBLIC_URL`, `OAUTH_SECRET`…).
4. **Persistent Storage:** a volume with the destination path **`/app/data`**.
5. **Deploy**, then create the access keys at `/admin` or from the terminal.

**Docker Compose build pack:** Coolify reads [docker-compose.yml](../docker-compose.yml), which already declares the variables and the `kommo-mcp-data` volume. Set the values in Coolify's UI and assign the domain to the `kommo-mcp` service on port 3000.

## 4. Dokploy, CapRover, Railway, Render and others

The same recipe works on any of them:
- build from the `Dockerfile`,
- expose port `3000` behind HTTPS,
- mount a persistent volume at `/app/data`,
- set `ADMIN_TOKEN` (and the optional variables),
- run exactly 1 instance.

## 5. Plain Docker

```powershell
docker build -t kommo-mcp .
docker run -d --name kommo-mcp --restart unless-stopped -p 3000:3000 -v kommo-mcp-data:/app/data -e ADMIN_TOKEN=<random> kommo-mcp
```

Or with Compose: uncomment `ports` in `docker-compose.yml`, put the values in a `.env` next to it, then run `docker compose up -d --build`.

Put a reverse proxy with HTTPS in front (Caddy, Nginx, Traefik): Kommo tokens travel in the request headers. If the proxy limits the body size (Nginx: `client_max_body_size`), raise it to `MAX_BODY_MB`. Traefik, used by Easypanel and Coolify, has no limit by default.

Without a proxy in front, set `TRUST_PROXY=0`. Otherwise clients could fake their IP with `X-Forwarded-For`.

## Access keys

Access keys say which agents may use your server; the Kommo token each agent sends still decides which Kommo account it works on. They are created on the server, and **only their hash is stored** (in `/app/data/access-keys.json`). The full key is shown once, when it is created.

As soon as one key exists, every request with Kommo credentials must send a key as `x-api-key`. Revoking a key applies within seconds, also to OAuth connections made with it. Revoking the last one opens the server again.

There are three ways to manage them; use whichever you like, they share the same file:

**Admin page** (needs `ADMIN_TOKEN`): open `https://mcp.example.com/admin`, log in with `ADMIN_TOKEN`, then create, view and revoke keys.

**Container console** (Easypanel: the service's *Console* tab; Coolify: *Terminal*; plain Docker: `docker exec -it kommo-mcp sh`):

```sh
node dist/cli.js keys create "n8n production"
node dist/cli.js keys list
node dist/cli.js keys revoke <id>
```

**Admin API** (needs `ADMIN_TOKEN`), for automation:

```powershell
curl.exe -X POST https://mcp.example.com/admin/api/keys -H "Authorization: Bearer <ADMIN_TOKEN>" -H "Content-Type: application/json" -d '{\"label\":\"n8n production\"}'
```

```powershell
curl.exe https://mcp.example.com/admin/api/keys -H "Authorization: Bearer <ADMIN_TOKEN>"
```

```powershell
curl.exe -X DELETE https://mcp.example.com/admin/api/keys/<id> -H "Authorization: Bearer <ADMIN_TOKEN>"
```

Without `ADMIN_TOKEN`, `/admin` answers 404 and only the console can manage keys.

## After deploying

- `GET https://mcp.example.com/health` → `{ "ok": true, … }`.
- Create at least one access key (above).
- Connect an agent: URL `https://mcp.example.com/mcp?subdomain=yourcompany`, headers `Authorization: Bearer <Kommo token>` and `x-api-key: <access key>` (see [Connecting MCP clients](../README.md#connecting-mcp-clients)).
- claude.ai and Claude Desktop use OAuth: `PUBLIC_URL` and `OAUTH_SECRET` must be set. The connection page asks for the access key.
- The audit log is in the volume at `/app/data/audit.log`. It grows without limit: rotate or archive it from time to time, or set `AUDIT_LOG_FILE=off`.

## Optional: stored accounts

If you prefer the server to hold Kommo tokens (clients then use server API keys), provide `tenants.json` as the `TENANTS_JSON` variable (`npm run tenants:env` prints it as one base64 line) or as a file mounted at `/app/tenants.json`, plus the `KOMMO_TOKEN_…` variables it references. Restart after changing it. See the README's *Stored accounts*.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `401 Invalid or missing server access key` | The agent must send a key created on this server as `x-api-key`. Check that it was not revoked (`/admin` or `keys list`) |
| Access keys disappeared after a redeploy | No volume at `/app/data`: mount one, then create the keys again |
| `/admin` answers 404 | `ADMIN_TOKEN` is not set (or is shorter than 24 characters, which stops the server at startup) |
| `403 Forbidden` when using the admin page | Open it at the server's own address; the proxy must keep the `Host` header (Traefik does) |
| `401 Kommo rejected the token` | The agent's Kommo token is wrong, expired, revoked or from another account |
| `could not write the audit log` in the logs | Mount a volume at `/app/data`, or set `AUDIT_LOG_FILE=off` |
| The container restarts / shows as unhealthy | Check the logs. The health check calls `http://127.0.0.1:$PORT/health` inside the container |
| 502 / Bad Gateway from the panel | The domain's container port is not 3000, or the app is still starting |
| OAuth login page does not open from claude.ai | `PUBLIC_URL` is missing or is not exactly the public HTTPS address |
| OAuth clients disconnected after a redeploy | `OAUTH_SECRET` is unset (a random one is used per start) or changed |
| OAuth clients disconnected after creating the first access key | Expected: the server is now locked. Connect again and enter the access key |
| Messages lost or out of order after scaling | Go back to 1 replica |
