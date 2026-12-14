# Torn Price Watch

Userscript for [Torn](https://www.torn.com): watch items and get an alert when one is listed under your max price, on the item market or in a player's bazaar.
It also finds bazaar flips across whole item categories.

## Install

With Violentmonkey, Tampermonkey or Torn PDA, open [torn-price-watch.user.js](https://raw.githubusercontent.com/LittleBigDev/torn-price-watch/main/torn-price-watch.user.js) and confirm. Updates then arrive automatically.

## Use

Click the price tag icon next to your status icons. In **Settings**, enter a **Public Only** API key and pick how often to check (30 s, 1, 2 or 5 min). In **Watch**, add items with their max price, set as a percent of market value (**%**), market value plus or minus a dollar amount (**±$**, e.g. -50000), or a fixed price (**$**). Switching mode keeps the same price. A % or ±$ watch follows the market value (refreshed daily) and never alerts on an item without one.

- The watch list shows the cheapest item market and bazaar price of each item, green when under your max; click a price to open that listing. With [TornTools](https://github.com/Mephiles/torntools_extension), bazaar links outline the item and scroll to it.
- Below it, pick an item to see its 5 cheapest listings under your max, refreshed at every check.
- A new listing under your max triggers a browser notification (when the userscript host supports it) and an alert bar on top of the page, on every Torn tab. It always points to the cheapest current listing and stays until that item has nothing under your max, or until you close it.
- **Pause** stops all automatic checks (no API calls) until you resume. To silence alerts but keep checking, uncheck **Enable notifications** in Settings.
- **Share settings** (in Settings) copies your watch list, max prices and check interval as JSON, or imports someone else's (it replaces your list). Your API key is never included.
- Item market listings come from the Torn API, bazaar listings from [weav3r.dev](https://weav3r.dev) (community data, can lag a few minutes).

## Flipping

The **Flipping** tab watches whole item categories (Drug, Plushie, Flower..., picked under Flipping in Settings) in bazaars only, to buy under the market and resell.

- For each item, the **wall** is the cheapest bazaar listing holding at least 5 times the average stock of its 10 nearest listings (listings over 105% of market value are ignored as parked stock). A wall does not vanish in minutes: the reference resale is $1 under it, but never over the market value (a wall over it is a seller nobody follows). An item with no wall (thin market, no big stack) is still checked against the market value, and it is always at least **risky**. A listing is an opportunity when its margin against that resale reaches the **Minimum margin** set in Settings (5% by default, included) and its total gain reaches the minimum gain per listing.
- An item with no wall (market too thin) is left out: no reliable resale price.
- You get an alert when a bazaar listing reaches your minimum margin. The tab shows one row per item (units and price range of its listings, linked to the item market search, where [TornW3B Companion](https://weav3r.dev) shows the bazaars) with the best margin per unit (in $ or in % of the purchase price, set in **Settings**, the list is sorted by it) and in total, and the market value trend over 7 days (arrow, as on YATA).
- Each opportunity gets a risk label (hover or tap it for the reasons): **safe**, **neutral** (no risk found, but the market value trend is not loaded yet), **risky** (one risk) or **very risky** (several). Risks seen: market value down over 3% in 7 days; unstable wall over 102% of market value; wall holding fewer units than you would buy; big stack under the wall (the margin holds only if you buy all of it: the rest would become the wall); and, from the 7-day log once there is enough data: wall that fell by over 5% at least twice, resale at the wall taking over 6 h for your units, listings under the wall that other flippers leave for over 3 h, gap far above the usual gap of the item. Game events are not detected.
- **contested** (grey badge): listings under the wall of this item usually vanish within two checks. Not a risk of loss: buy at once or you will miss it.
- A listing whose total margin is under your minimum gain per listing ($10,000 by default, in **Settings**) is ignored: it does not pay for the clicks.
- **Banned items** (Settings, under Flipping): left out of flipping: not searched, not listed in the tab, no alert. Unban with ✕. Banned items are part of the shared settings.
- Walls are refreshed every 10 minutes, a few items per check. Cheapest bazaar prices come in one call for all items.
- Each device keeps a 7-day log of the opportunities it saw (gap, how long they stayed listed), of the walls (price and units at each refresh) and of the time it actually watched, per hour. It feeds the risk labels, and the best hours line at the bottom of the Flipping tab.
- Only one Torn tab checks at a time. The script never buys anything: you do.

## Cash from your trade

If you keep your cash in a trade (a "ghost trade"), the 💵 button takes back what a purchase needs: at the end of each listing under your max (Watch) and next to the cost of each opportunity (Flipping). It asks for the cost minus the cash on you, and is hidden when the cash on you already covers it.

- The trade used is the last one you opened on its money page (Trades, your trade, Add money). Open it once so the script knows it.
- Away from that page, 💵 opens it. There, a second click on 💵 lowers the money in the trade by that amount and clicks Torn's own Change button.

## License

MIT
