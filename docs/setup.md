# Setting up Lines at lines.tommasomorganti.com

There are three kinds of secrets, and each does one thing:

| Secret                               | Opens                                                        | Lives in            |
| ------------------------------------ | ------------------------------------------------------------ | ------------------- |
| GitHub token                         | reading PoliNetwork's public repos                           | Portainer, on Nayru |
| Access service token (ID and secret) | Cloudflare's door, for machines that can't sign in           | Naydra              |
| `LINES_AGENT_TOKEN`                  | Lines itself, as an agent: to-dos, notes, questions, reports | both                |

A machine needs the last two together. A service token alone gets past Cloudflare but Lines still refuses it.

## 1. GitHub token

1. GitHub → **Settings** → **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. Name it `lines (nayru)`. Resource owner: your own account. Pick an expiration you'll notice, such as a year.
3. Repository access: public repositories only. Add **no** permissions. Every fine-grained token can already read public repos.
4. Put it in the stack's variables as `GITHUB_TOKEN`.

This token can't write anywhere, so a leak costs little. Lines leaves private repos out even if a token could read them.

## 2. Lines' own tokens

On your Mac, run `openssl rand -hex 32` twice, for `LINES_AGENT_TOKEN` and `LINES_WIDGET_TOKEN`.

## 3. Cloudflare Access application

Do this before the hostname points at Lines.

1. **Zero Trust** → **Access controls** → **Applications** → **Create new application** → **Self-hosted and private** → **Add public hostname**: `lines.tommasomorganti.com`.
2. Under **Access policies**, add one with action **Allow** that includes only your email.
3. Under **Identity providers**, leave only PocketID, and turn on **Apply instant authentication** to skip the provider list.
4. Create it. Then **Edit** → **Additional settings** → copy the **Application Audience (AUD) Tag** to `ACCESS_AUD`.
5. `ACCESS_TEAM_DOMAIN` is `<your team name>.cloudflareaccess.com`.

## 4. Service token for Naydra

1. **Access controls** → **Service credentials** → **Service Tokens** → **Create Service Token**. Name it `naydra`, choose a duration, **Generate token**.
2. Copy the Client ID and the Client Secret now. The secret is shown only once.
3. Back in the Lines application, add a second policy: action **Service Auth**, include → selector **Service Token** → `naydra`. With **Allow** instead, Cloudflare would send Naydra to the sign-in page.

Make another one, `widgets`, when the iPhone and Mac widgets exist, so you can revoke it alone.

## 5. Start it

1. Set the variables from `.env.example` in Portainer's stack settings, or in an `.env` file next to `compose.yml`. `LINES_ORG` and `LINES_ME` are only needed when the database is new. `LINES_PORT` picks the port on the host (3000 if you leave it out).
2. Start the container. If GHCR refuses the image, make the package public in its settings on GitHub.
3. In the tunnel, add the public hostname `lines.tommasomorganti.com` → `http://<Nayru>:<LINES_PORT>`. If cloudflared shares a Docker network with Lines, use `http://lines:3000` instead.
4. Open the site. The first sync takes about a minute.

Check Naydra's door from your Mac. The answer should be JSON. An HTML page or a redirect means the Service Auth policy isn't matching:

```sh
curl -s https://lines.tommasomorganti.com/api/widget \
  -H "CF-Access-Client-Id: $ID" -H "CF-Access-Client-Secret: $SECRET" \
  -H "Authorization: Bearer $LINES_AGENT_TOKEN"
```

## 6. Naydra

The box needs three secrets: the service token's ID and secret, and `LINES_AGENT_TOKEN`. They go into the box repo's encrypted secrets file, never into a chat or a commit. Its `lines` role runs the dispatcher (`LINES_BOX` gives the box a name on the page, if the hostname isn't nice enough) and gives every agent the MCP server through a local address, so the secrets stay in one file.

No T3 Code token is needed. The dispatcher uses the `t3 thread` command as the same user.

## 7. Optional: changes at once instead of within a minute

1. Generate one more secret for `LINES_WEBHOOK_SECRET`.
2. In the Lines application: **Destinations** → **Public path overrides** → **Manage public paths** → add `/webhooks/github`, **Apply**, then **Save**.
3. In PoliNetworkOrg's settings, add a webhook to `https://lines.tommasomorganti.com/webhooks/github` with content type `application/json`, that secret, and the events for issues, pull requests, reviews, comments and check suites.

Anyone can reach that one path, so Lines checks GitHub's signature on it. The webhook only tells Lines to look again.
