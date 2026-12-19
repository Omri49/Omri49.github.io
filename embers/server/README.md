# Embers server

A tiny relay: one Durable Object per camp passes messages between its players. It stores nothing.

    npx wrangler login     # once, opens the browser
    npx wrangler deploy    # prints https://embers.<account>.workers.dev

Then set `SERVER` in `../net.js` to the `wss://` version of that address.

To test locally: `npx wrangler dev --port 8788`, then open the game with `?server=ws://127.0.0.1:8788`.
