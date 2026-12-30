# op CLI examples (from op help)

## Sign in

- `op signin`
- `op signin --account <shorthand|signin-address|account-id|user-id>`

## Read

Prefer passing a secret reference to the consuming process with `op run`. Do not print resolved secrets to chat or tool logs.

## Run

- `export DB_PASSWORD="op://app-prod/db/password"`
- `op run -- ./app` (the application reads `DB_PASSWORD` without printing it)

## Inject

If the application requires a file, inject into an authorized owner-only location, never a shared checkout or stdout.

## Whoami / accounts

- `op whoami`
- `op account list`
