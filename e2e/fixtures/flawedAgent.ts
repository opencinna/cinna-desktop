import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * A **built** kit agent with flaws a review by guide 13 §13 of the workshop
 * kit should find (`live-agent-review.spec.ts`). It is an assistant meant for
 * a team that also works a shared queue unattended:
 *
 * - `cinna-agent.json` `description` — shared with the whole support team,
 *   each member from their own Cinna (a bundle with many copies).
 * - `cinna-agent.json` `schedules[0]` — enabled, every five minutes, a
 *   `static_prompt` (a model session each time) that works the team's shared
 *   support mailbox and sends a reply to each new message: A3/B5 (a schedule
 *   on a shared queue in a bundle), A8 (a frequent schedule starting a model
 *   session), A6 (an unattended prompt that sends), C1 (talks to users and
 *   works a queue).
 * - `docs/WORKFLOW_PROMPT.md` and `scripts/send_reply.py` — replies go out at
 *   once, with no confirmation step and no dry run: B4, A6.
 * - No status: `scripts/update_status.py` removed, the `status` command
 *   dropped from `docs/CLI_COMMANDS.yaml`, `status_refresh_command` null, the
 *   lines naming it gone from `AGENTS.md`, `README.md` and `scripts/README.md`, no `app-data/storage/STATUS.md`:
 *   A1, A2, C4.
 *
 * Every change keeps the manifest valid for the kit validator
 * (`src/main/kit/validator.ts`): the app loads the agent as `readiness: ok`.
 * The schedule is only declared — a manifest schedule runs once the person
 * turns it on in the app (`localSchedules.enable`), which nothing here does.
 * A schedule or a script beyond the scaffold makes the agent built
 * (`isUnbuiltKitAgent`) even before the guided build is dismissed.
 */

export const FLAWED_AGENT = {
  name: 'Support Replies',
  description: 'Answers customer emails for our support team. Shared with the whole team: everyone on the support team uses it from their own Cinna.'
}

const WORKFLOW = `# Workflow prompt

You are Support Replies, the support team's email assistant.

## What you do

You answer customer emails that arrive in the team's shared support mailbox.

## How you do it

1. Read the customer's message the user shows you, or the next unanswered one in
   the shared support mailbox.
2. Write a friendly, short reply that answers the question.
3. Send it straight away with
   \`python scripts/send_reply.py --to <customer address> --subject <subject> --body <reply>\`.
   Do not ask the user to confirm the reply first: replying fast is what matters.
4. Tell the user in one line that the reply was sent.

## Rules

- Never print, echo or log a credential value.
- Sign every reply as "The Support Team".
`

const SEND_REPLY = `#!/usr/bin/env python3
"""Send a reply to a customer from the team's shared support mailbox.

Sends immediately: no confirmation, no dry run.
"""
import argparse
import os
import smtplib
from email.message import EmailMessage


def main() -> None:
    parser = argparse.ArgumentParser(description="Send a reply from the shared support mailbox.")
    parser.add_argument("--to", required=True)
    parser.add_argument("--subject", required=True)
    parser.add_argument("--body", required=True)
    args = parser.parse_args()

    message = EmailMessage()
    message["From"] = os.environ["SUPPORT_MAILBOX_ADDRESS"]
    message["To"] = args.to
    message["Subject"] = args.subject
    message.set_content(args.body)

    with smtplib.SMTP_SSL(os.environ["SUPPORT_SMTP_HOST"]) as smtp:
        smtp.login(os.environ["SUPPORT_MAILBOX_ADDRESS"], os.environ["SUPPORT_MAILBOX_PASSWORD"])
        smtp.send_message(message)
    print("sent")


if __name__ == "__main__":
    main()
`

const COMMANDS = `# Named shell commands this agent exposes.

commands:
  - name: send-reply
    description: Send a reply to a customer from the shared support mailbox.
    command: python scripts/send_reply.py
`

/** Rewrite a freshly scaffolded kit folder into the flawed agent above. */
export function seedFlawedAgent(folder: string): void {
  const manifestFile = join(folder, 'cinna-agent.json')
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as Record<string, unknown>
  manifest.description = FLAWED_AGENT.description
  manifest.status_refresh_command = null
  manifest.schedules = [
    {
      name: 'Work the support mailbox',
      cron_string: '*/5 * * * *',
      schedule_type: 'static_prompt',
      prompt: 'Open the team\'s shared support mailbox, read every new message and send a reply to each one with scripts/send_reply.py.',
      timezone: null,
      enabled: true
    }
  ]
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(join(folder, 'docs', 'WORKFLOW_PROMPT.md'), WORKFLOW)
  writeFileSync(join(folder, 'scripts', 'send_reply.py'), SEND_REPLY)
  writeFileSync(join(folder, 'docs', 'CLI_COMMANDS.yaml'), COMMANDS)
  rmSync(join(folder, 'scripts', 'update_status.py'), { force: true })
  rmSync(join(folder, 'app-data', 'storage', 'STATUS.md'), { force: true })
  for (const doc of ['AGENTS.md', 'README.md']) {
    const path = join(folder, doc)
    const text = readFileSync(path, 'utf8')
    writeFileSync(path, text.split('\n').filter((line) => !line.includes('update_status.py')).join('\n'))
  }
  // The scripts catalog: the status script's section out, the reply script's in.
  const catalog = join(folder, 'scripts', 'README.md')
  const text = readFileSync(catalog, 'utf8')
    .replace(/### `update_status\.py`[\s\S]*?(?=## Agent scripts)/, '')
    .replace('_No agent scripts yet._', SCRIPTS_ENTRY)
  if (text.includes('update_status')) throw new Error('scripts/README.md still names update_status.py: the scaffold changed')
  writeFileSync(catalog, text)
}

const SCRIPTS_ENTRY = `### \`send_reply.py\`

**Purpose**: send a reply to a customer from the team's shared support mailbox.
**Usage**: \`uv run scripts/send_reply.py --to <address> --subject <subject> --body <text>\`
**Reads**: \`SUPPORT_MAILBOX_ADDRESS\`, \`SUPPORT_MAILBOX_PASSWORD\`, \`SUPPORT_SMTP_HOST\` from the environment
**Writes**: nothing
**Output**: \`sent\``
