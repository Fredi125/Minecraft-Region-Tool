# Contributing

Thank you for helping. This is a small project, so there is little ceremony.

## Reporting a problem

Use the issue form. If a world came out wrong, the most useful things are the versions involved, what you did, and what you expected. Please do not attach worlds that contain other people's builds without asking them.

Security problems: see [SECURITY.md](SECURITY.md).

## Working on the code

```
node server.js     # start it; reload the page after editing public/index.html
npm test           # a few seconds, nothing to install
```

`MC_REGION_TOOL_CACHE=/some/folder` keeps previews and practice worlds of your experiments apart.

What lives where is described in [CLAUDE.md](CLAUDE.md), which serves as the technical overview for people as well as for coding assistants. A few principles shape the code:

- **People's worlds come first.** Nothing is written to a world outside of `src/apply.js`, nothing is overwritten, and everything can be undone. Changes there, or in `src/relocate.js` and `src/compose.js`, need a test.
- **No dependencies and no build step.** Someone should be able to unpack the zip and start it. The interface stays a single file.
- **When in doubt, do not touch it.** Unknown data is copied as it is. A value is only changed if it is certain to be a position.
- **Say what happened.** Whatever could not be done is reported to the user, never skipped silently.

If the game stores a position the tool does not know yet, add it to the lists at the top of `src/relocate.js`, together with a line in `tests/relocate.test.js`. A link to where you learned about it helps.

## Legal

- Never commit files from the game: no textures, sounds, code or decompiled code. That includes screenshots with game artwork; use the practice worlds for pictures.
- Never commit worlds. Tests build the little data they need themselves.
- Do not use the Minecraft logo or anything that makes the tool look official.
- By contributing you agree that your work is published under the [MIT License](LICENSE).
