# Security

## Reporting a problem

Please do not open a public issue. Use **Security, Report a vulnerability** on the GitHub page of this project. Only the latest version receives fixes.

## What the tool protects against

The tool is a small web server on your own computer that can change files, and it reads worlds that may come from strangers. These are the assumptions behind it:

- **Other computers** cannot connect. The server only listens on `127.0.0.1`.
- **Websites open in the same browser** cannot use it. Every request needs a secret that is new on each start and only appears in the tool's own page. Requests under any other host name are refused, which stops DNS rebinding, and the page cannot be embedded elsewhere.
- **Worlds from the internet** are treated as untrusted. Names are only ever shown as text, damaged or manipulated files are refused or reported, unpacking has a size limit, and a manipulated backup or layout file cannot make the tool write outside the world it belongs to.
- **No program is started with data from a world.** The tool only opens its own address in your browser, and folders in your file manager when you ask for it.
- **Layout files from others** can name worlds in other places. If one points to another computer, the tool asks before it opens it.

It does not protect against other programs running under your own user account. Those can change your files anyway.
