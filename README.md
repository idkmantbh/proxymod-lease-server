# proxymod-lease-server

Keeps Proxy Mod on several devices from using the same proxy (or the same real IP) at once.

- Render: New -> Web Service -> this repo. Start command: `node server.js`.
- Environment variable `SECRET`: any long random text. Enter the same text in the mod on each
  device: `/proxyserver set <url> <secret>`.
- Everything is kept in memory: after a restart the devices claim their proxies again within seconds.
