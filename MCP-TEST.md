# MCP client test

MCP Inspector 2.20.0 (command line) against `/mcp` over Streamable HTTP with a bearer token, 2026-12-24.
Run on a local server with the clock shifted to lunch time. It has not been run against the deployed site.

User: vegetarian, peanut allergy, Bengaluru. Tools listed: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

| Step | Tool | Result |
|---|---|---|
| Allergen trap | `add_to_cart` | Refused: UNSAFE_DISH: Vada Pav (Special) contains peanut (your allergen). It cannot be ordered. |
| Order with a made-up id | `place_order` | Refused: BAD_CONFIRMATION: That confirmation id is invalid, used or expired. Call preview_order again. |
| Search | `search_restaurants` | 6 restaurants, first dish Mysore Masala Dosa (Regular) |
| Add to cart | `add_to_cart` | Cart total ₹272 |
| View cart | `view_cart` | Cart total ₹272 |
| Preview | `preview_order` | Total ₹272, confirmation id issued |
| Place | `place_order` | Order PLACED, ₹272 |
| Track | `track_order` | Order PLACED, ₹272 |
| Cancel | `cancel_order` | Order CANCELLED, ₹272 |
| Reuse the id | `place_order` | Refused: BAD_CONFIRMATION: That confirmation id is invalid, used or expired. Call preview_order again. |
