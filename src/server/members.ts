/** Who is still in the organization. Whoever isn't loses Lines at the next look. */
import type { GitHubApp } from "./github-app";
import type { Store } from "./store";

export const MEMBERS_EVERY = 36e5;

/**
 * An account from before there was signing in only has a login, and that could be somebody else's one day. So GitHub is asked
 * whose it is as soon as possible, and not only when somebody signs in with it.
 *
 * Then one list for everybody, by their numbers, because logins can change. If somebody isn't on it, GitHub is asked about them
 * alone, and only a clear no counts. An answer that is missing something throws before anybody loses anything.
 */
export async function checkMembers(store: Store, github: Pick<GitHubApp, "member" | "members" | "hasLeft">) {
  for (const u of store.unknown()) {
    const m = await github.member(u.login);
    if (m?.active) store.known(u.id, m.id);
  }
  if (!store.signedUp().length) return;
  const list = await github.members();
  for (const u of store.signedUp()) {
    const login = list.get(u.github);
    if (login) store.renamed(u.id, login);
    else if (await github.hasLeft(u.github)) store.leave(u.id, "left");
  }
}
