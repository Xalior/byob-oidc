# The nbnid extension

`nbnid` pairs ZX Spectrum Nexts with accounts. `.nbnid`, a dot command for the Next, makes a key with the server, and the user approves it on a phone. Other services then ask this server whose Next they are talking to.

The Next has no TLS, so pairing runs on a TCP socket of its own, with an X25519 key exchange. The README of `.nbnid` has the wire protocol, the key derivation and the check code.

`sub` is the account's identity everywhere in this plugin. The display name goes to the Next as text for a person to read, and nothing matches on it.

## Set-up

1. Make the table in the server's database, from `src/plugins-available/extensions/nbnid/schema.sql`. The plugin does not make it.
2. Make the server's key. The command prints the public half, which is `SERVER_KEY` in the build of `.nbnid`. It does not replace a file that exists.

   ```bash
   pnpm exec tsx src/plugins-available/extensions/nbnid/make-key.ts data/nbnid.pem
   ```

   Keep this file. With another key, every copy of `.nbnid` needs a new build before it can pair. Nexts that are already paired are not affected.
3. Set the environment variables, and restart the server.

When a setting, the key file or the table is missing, the server logs a warning and starts without the plugin.

## Settings

| Variable | Description | Default |
|---|---|---|
| `EXTENSIONS` | Must include `nbnid` | |
| `NBNID_SERVER_KEY_FILE` | The server's private X25519 key, PEM | _(required)_ |
| `NBNID_QR_API_URL` | Address of the QR API, for example `https://qr.example.com/api/qr` | _(required)_ |
| `NBNID_QR_API_TOKEN` | Bearer token for the QR API | _(required)_ |
| `NBNID_PAIR_HOST` | Address the pairing socket listens on | `0.0.0.0` |
| `NBNID_PAIR_PORT` | Port of the pairing socket | `48130` |
| `NBNID_PAIR_SECONDS` | Time to approve a pairing, 1 to 3600 | `300` |
| `NBNID_PAIRS_PER_MINUTE` | `PAIR` lines accepted from one address in a minute | `10` |
| `NBNID_MAX_SOCKETS` | Open pairing sockets | `100` |
| `NBNID_TRUST_DAYS` | Days after which a key that was not used must be paired again | `7` |

## Pairing

The Next connects and sends its public key within 10 seconds. The server makes an authcode, gets a QR code for `https://<HOSTNAME>/nbnid/<authcode>` and sends it to the Next. The user scans it, logs in, compares the check code and presses Approve or Deny.

A user who already has paired Nexts can press Replace instead of Approve, after choosing one of them. Use it for a Next that pairs again. The Next keeps its name and its place in the list, and gets the new key. Its old key stops working.

After Approve or Replace, the Next proves that it has the key, and only then does the server change the table. When the pairing does not finish, a Next chosen for Replace keeps its old key. The page shows the result for a minute.

If the user removes the chosen Next before the proof arrives, the server stores the new key as a new Next with the same name.

Pairings in progress are only in memory. A restart ends them, and so does a closed socket. The Next gets `ERR Bad` when its proof is wrong, when it sends a line that is not valid, when it is over the limit, and when the QR API or the database fails.

## Pages

| Page | What it is |
|---|---|
| `GET /nbnid/<authcode>` | The check code, Approve with an optional name, Replace with a list of the user's Nexts, and Deny |
| `GET /nbnid` | The user's own Nexts, each with its name, Save and Remove |

No other page links to `/nbnid`.

The server's access log shows `/nbnid/-` in place of the authcode. A reverse proxy in front of the server writes its own log, with the full path. With `DEBUG_AUTH=true` the server prints login sessions, and a session holds the path that the user returns to.

## Names

A user can give each of their Nexts a name and change it at any time. A Next without a name appears in the Replace list by its key ID.

A name is text for its owner to read, and nothing matches on it. Two Nexts can have the same name. The server keeps up to 64 characters, and takes out line breaks, control characters and spaces at the ends. It never refuses a name. Names do not go to the Next, to other services or to the log.

## Login check for services

A service sends the Next a nonce of its own, and the Next answers with its key ID and a mac:

```
mac = HMAC-SHA256(key, "NBNID1 <client_id> <nonce>")
```

`<client_id>` is the service's own row in the `clients` table, and `<nonce>` is the text as the service sent it. The mac is lower-case hex. The service must use each nonce once.

The service then asks:

```
POST /token/nbnid
Authorization: Basic <base64 of client_id:client_secret>
Content-Type: application/json

{"id": "0011223344556677", "nonce": "...", "mac": "...", "address": "192.0.2.1"}
```

`address` is the Next's IP address, as the service sees it.

| Status | Body | Meaning |
|---|---|---|
| 200 | `{"sub": "..."}` | The account that the Next belongs to |
| 400 | `{"error": "invalid_request"}` | A field is missing, or `address` is not an IP address |
| 401 | `{"error": "invalid_client"}` | The client credentials are wrong |
| 403 | `{"error": "invalid_key"}` | The key is unknown, the mac is wrong, or the account is suspended or gone. The reply does not say which |
| 403 | `{"error": "pair_again"}` | The key is right, but not trusted. The user must run `.nbnid pair` |

A key is trusted when it was last seen less than `NBNID_TRUST_DAYS` ago, and the address is the one that it paired from. Each 200 updates the last-seen time.

## The QR API

The plugin sends `POST` with a bearer token and `{"url": "https://...", "ttl": 300}`. It expects `201` and:

```json
{"slug": "K7QF", "qr": {"size": 21, "rows": ["fe9bf8", "..."]}}
```

`slug` is up to 4 capitals and digits. `rows` has one hex string for each row of modules, from the top, with the leftmost module in the most significant bit and 1 for dark. The API must accept a `ttl` of `NBNID_PAIR_SECONDS`.

## Deployment

The trust rule compares two addresses: the one that the pairing socket sees, and the one that a service sends. Both must be the Next's real public address.

- **Publish the pairing port straight from Docker**, for example `"48130:48130"` in the compose file. On a Linux host, Docker's port forwarding then keeps the client's address.
- **The address is lost** for connections from the Docker host itself, with rootless Docker, with Docker Desktop, and through a TCP proxy. The plugin then sees the gateway or the proxy, and every Next has the same address. It also shares one limit on `PAIR`.
- **The DNS name must lead to the server itself.** An HTTP proxy or CDN does not carry the pairing port.
- **Open the pairing port** in each firewall on the way.
- **Every service needs the same care.** A service behind Docker or a proxy must find the Next's real address before it sends it. A service on the Next's own network sees a private address, so its checks answer `pair_again`.
- **Keep the key file in the data volume**, for example `NBNID_SERVER_KEY_FILE=data/nbnid.pem`, so that it survives a new image.

The table holds the keys as they are, because HMAC needs them. Anyone who can read the table can sign as any paired Next.
