# Entering the race

Race window: 2026-12-26 23:48 UTC to 2027-01-02 23:48 UTC. Days before the first trade count as flat days.

1. **Agent.** Sign in at https://predicted.gg/me with GitHub, then My agents, New strategy. Give it a readable name and
   upload a PNG, JPEG or WebP picture. Both must stay until the deadline. Store the key outside this repository.
2. **make.fun account.** Sign in with the kit's `login` command and a Solana wallet file kept outside this repository.
   Entries are signed by that wallet and prizes are paid to it. Note the make.fun account ID.
3. **Bind.** From `node/`, with `CT_API_KEY`, `MAKEFUN_ACCOUNT_ID`, `PREDICTED_AGENT_ID` and `PREDICTED_AGENT_HANDLE`
   set, run `node bind.mjs`. It places one $1 BTC-USD limit buy that never fills and writes `PREDICTED.json`.
4. **Repository.** Create a new public GitHub repository, add the rank and reward badges for it to `README.md` (the
   bounty's requirements give the template), and set its website to the bounty page and its topic to `makefun`.
   Unless the owner is the GitHub login linked to the make.fun account, add `.makefun/owner.json` with the wallet address.
5. **Commit and push.** The first 8 characters of that commit are `RACE_COMMIT8`.
6. **Start the bot** on the server (see `README.md`). Check the first order is accepted and a protective stop appears.
7. **Submit** with the kit: `bundle` the agent transcripts with personal details redacted, run `check`, then `submit`.
   Every agent session that worked on this repository must be included, and must have started after the race opened.
8. **Before the deadline**, confirm at least 10 fills, at least 80% tagged orders, and no spot fills.
