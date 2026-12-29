# Setting up Lines at lines.tommasomorganti.com

There are three kinds of secrets, and each does one thing:

| Secret                               | Opens                                                        | Lives in                       |
| ------------------------------------ | ------------------------------------------------------------ | ------------------------------ |
| The GitHub App's keys                | reading PoliNetwork's public repos                           | Lines' database, on Nayru      |
| Access service token (ID and secret) | Cloudflare's door, for machines that can't sign in           | Naydra                         |
| `LINES_AGENT_TOKEN`                  | Lines itself, as an agent: to-dos, notes, questions, reports | Portainer on Nayru, and Naydra |

A machine needs the last two together. A service token alone gets past Cloudflare but Lines still refuses it.

## 1. The way in for GitHub's webhooks

Do this once the Access application exists (step 3). In Zero Trust, open the Lines application: **Destinations** → **Public path overrides** → **Manage public paths** → add `/webhooks/github`, **Apply**, then **Save**.

Anyone can reach that one path, so Lines checks GitHub's signature on it. A webhook only tells Lines to look again. Without this step Lines works too, up to a minute behind, and its "Status" page says why.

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

Make another one, `widgets`, when the iPhone and Mac widgets exist, so you can revoke it alone. The same goes for an agent on another machine. Lines' own token for either comes from your page in Lines, behind your face at the top right.

## 5. Start it

1. Set `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `LINES_AGENT_TOKEN` and `LINES_WIDGET_TOKEN` in Portainer's stack settings. `LINES_PORT` picks the port on the host (3000 if you leave it out).
2. Start the container. If GHCR refuses the image, make the package public in its settings on GitHub.
3. In the tunnel, add the public hostname `lines.tommasomorganti.com` → `http://<Nayru>:<LINES_PORT>`. If cloudflared shares a Docker network with Lines, use `http://lines:3000` instead.
4. Open the site. A new Lines asks for the organization. Press **Create the GitHub App**, confirm on GitHub, choose **All repositories** (Lines leaves private ones out) and install. The first sync takes about a minute.

**From a personal token to the App.** A Lines that has `GITHUB_TOKEN` goes on with it. Click the dot at the top right → **Create the GitHub App**, and do the same on GitHub. Lines changes over as soon as the App is installed, and keeps everything it knows. Then "Status" says that the token isn't used any more: take `GITHUB_TOKEN` and `LINES_WEBHOOK_SECRET` out of the stack, restart it, and delete the token on GitHub.

Check Naydra's door from your Mac. The answer should be JSON. An HTML page or a redirect means the Service Auth policy isn't matching:

```sh
curl -s https://lines.tommasomorganti.com/api/widget \
  -H "CF-Access-Client-Id: $ID" -H "CF-Access-Client-Secret: $SECRET" \
  -H "Authorization: Bearer $LINES_AGENT_TOKEN"
```

## 6. Naydra

The box needs three secrets: the service token's ID and secret, and `LINES_AGENT_TOKEN`. They go into the box repo's encrypted secrets file, never into a chat or a commit. Its `lines` role runs the dispatcher (`LINES_BOX` gives the box a name on the page, if the hostname isn't nice enough) and gives every agent the MCP server through a local address, so the secrets stay in one file.

No T3 Code token is needed. The dispatcher uses the `t3 thread` command as the same user.
