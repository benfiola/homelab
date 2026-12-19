#!/usr/bin/env node
import { Command } from "commander";
import { run } from "./lib/cli.ts";
import { zotConfig } from "./lib/registry/config.ts";
import { issueTokens } from "./lib/registry/tokens.ts";
import { users } from "./lib/registry/users.ts";

// the zot registry that runs on the NAS: its configuration, and the tokens that publish to it

const program = new Command()
  .name("registry")
  .description(
    "the registry on the NAS: its configuration, and its publish tokens",
  )
  .showHelpAfterError();

program
  .command("config")
  .description(
    "print the registry's config.json: put it where the container reads it (/etc/zot/config.json)",
  )
  .option(
    "--enforce-retention",
    "remove what the retention policy says to, rather than only logging it",
  )
  .action((o: { enforceRetention?: boolean }) => {
    console.log(JSON.stringify(zotConfig(users, o), null, 2));
  });

program
  .command("token")
  .description(
    "make a new publish token for each user named, or for every user, and print each with its htpasswd entry. nothing is kept: put the entries in /etc/zot/htpasswd, in place of those of the same users, and make new tokens for any that are lost",
  )
  .argument("[user...]", "only these users")
  .action((named: string[]) => {
    const tokens = issueTokens(Object.keys(users), named);
    console.log(
      tokens
        .map((t) =>
          [
            t.user,
            "-".repeat(40),
            `token: ${t.token}`,
            `htpasswd: ${t.line}`,
          ].join("\n"),
        )
        .join("\n\n"),
    );
  });

if (import.meta.main) {
  await run(program);
}
