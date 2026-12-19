import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

// a name is the first part of the images a user pushes, so it is one of a repository's
export const checkUsers = (users: readonly string[]) => {
  for (const user of users) {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(user)) {
      throw new Error(
        `'${user}' is not a user name (lowercase letters and digits)`,
      );
    }
  }
  if (new Set(users).size !== users.length) {
    throw new Error("a user is listed twice");
  }
};

export const newToken = () => randomBytes(32).toString("base64url");

// a user's line of an htpasswd file, with the password hashed (zot reads bcrypt)
export const htpasswdLine = (user: string, password: string): string => {
  const result = spawnSync("htpasswd", ["-niB", user], {
    input: password,
    encoding: "utf-8",
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    throw new Error("htpasswd is not installed (it is in the dev shell)");
  }
  if (result.status !== 0) {
    throw new Error(`htpasswd: ${String(result.stderr).trim()}`);
  }
  return result.stdout.trim();
};

// a new token for each user named, or for every user if none is: the token, and its htpasswd line.
// nothing is kept: a token that is lost is replaced
export const issueTokens = (
  users: readonly string[],
  named: readonly string[],
): { user: string; token: string; line: string }[] => {
  checkUsers(users);
  if (users.length === 0) {
    throw new Error(
      "there are no users: add them to tools/lib/registry/users.ts",
    );
  }
  for (const user of named) {
    if (!users.includes(user)) {
      throw new Error(`no user '${user}' (have: ${users.join(", ")})`);
    }
  }
  return (named.length ? [...new Set(named)] : users).map((user) => {
    const token = newToken();
    return { user, token, line: htpasswdLine(user, token) };
  });
};
