# Certificates: definition of done + automatic acceptance test

The certificates feature is **DONE** when every scenario below passes on production. Anything new found after that goes to `BACKLOG.md` and does not block.

- **The test:** `scripts/acceptance/certificates.mjs`. It prints PASS / FAIL per scenario.
- **Run it** after every certificates-related deploy: `bash scripts/acceptance/run-prod.sh`.
- **A FAIL blocks** the "done" report.
- **Where it runs:** on production, against ADDVET, with the client's real files from `fixtures/addvet/` (not in git; see its README).
- **Cleanup:** everything the run creates is deleted at the end by the ids it recorded, and the numbering counters go back to their values before the run.

| # | Scenario | Pass when |
|---|---|---|
| 1 | Chat drop of COC + COA + HC + MO + invoice with «شهادات» | Goes to Express by code; one request; products = exactly the MO's products **and packs** (no extra pack) |
| 2 | Same drop again within 24 h | Reuses the same request; no new duplicate drafts |
| 3 | COC of every product | 0 blanks; composition identical to the source page (names, amounts, order, "ad 1 L", "Quantity not stated"); basis only when the source page prints one |
| 4 | COC render | No overflow / shrunk flags on amounts; no stray ":" |
| 5 | COA of every product | Nothing blocking (an unknown result / batch size is an empty cell, see #15); production / expiry dates and batch number filled **with source file + page** |
| 6 | COA content | No result printed from the sample; no result word inside a spec; results column shows amounts, not names |
| 7 | One-line answer «PRODUCT حجم 240 KG — Appearance Conforms, Identification Positive, pH 5.2, assay 99%» | All values filled, batch size keeps its unit |
| 8 | pH outside spec | Warning in the card; finalize refused without a comment |
| 9 | HC | One HC for the shipment; product rows = the request's products; consignee taken from the MO / invoice covering the shipment (never the sample's); exporter from the company |
| 10 | FSC (template not ready) | No FSC made; the card and the matrix say "FSC template isn't ready", in the UI language |
| 11 | Request from names «OLIGOVET 100ML / OLIGOVET 1L / addhepa» | 100ML matched; 1L offered as a new pack; lowercase matched |
| 12 | Numbering | Drafts take no number; finalize gives the next number with no gap and no repeat; COC / COA restart monthly; delete the test finals afterwards and reset the counters |
| 13 | Review chain | draft → in review → approved → final; edit after final → revision 2, and revision 1 stays read-only |
| 14 | Deep link with another company selected | Opens and switches company |
| 15 | COA: a test with no result (rule of 28 Nov, second decision) | Its row stays and its result cell is **empty**: no «N/A», no inference, no row removed, nothing re-flowed; an unknown batch size keeps its header line with an empty value; nothing blocks finalize; no watermark; the card and the editor say «نتايج ناقصة: pH، Assay — ابعتها في سطر وتتملى» |
| 16 | The result given later | Its empty cell is filled with the value (ADDHEPA after #7) |
| 17 | «N/A» | Printed only for a test the product type doesn't have (Sterility / Pyrogen on an oral product); never for an unknown value on any certificate |
| 18 | A COA with empty result cells | Finalizes as a normal certificate: a number given, no watermark |
| 19 | Experiment mode's batch size | Pack × quantity, or the quantity in its own unit; never «2400 L» for 2400 bottles (code check) |
| 20 | COA design untouched | Signature, table (its height) and footer render exactly as the source design: each COA and its template's design are rendered with the places hidden and compared pixel by pixel (above the table, the table, below it) |
| 21 | FSC: FSCAVIV22-066.pdf + «FSC لـ ADDHEPA و OLIGOVET و H-RESPI» | Exactly 1 FSC; its table = those 3 products (name, pack, form, category); none of the sample's 17 products; 0 blanks; finalize gives the next number (FSCAVIV26-067); outside the values the page is identical to the design (the table keeps its 17-row height; signature, footer text, its icons and QR in place) |
| 22 | A table bigger than its design (the HC, the FSC with one row more) | Grows only when what is below it moves as one piece (footer text, its icons, QR together, nothing overlapping); otherwise blocked (`table_full:N/k`), never a broken layout |
| 23 | No text crosses a cell border | Every filled place of every certificate stays inside its cell (measured on the stored render against the background's vertical rules and the design's other text); a longer text wraps inside its cell; the COA's «Analysis» cell reads «Constituents (per Litre)» / «Constituents (per mL)» (rule of 27 Nov) |

## How each scenario is checked

- **#1:** the 5-file drop goes through the app's services as the admin user. The card's suggestions are accepted, as with «اقبل الاقتراحات», and «طلّع الشهادات» is pressed. The request's lines are compared with the MO's 10 lines, product and pack.
- **#3:** each COC draft's composition rows are found, in order, on that product's page of the dropped COC file.
- **#7, #8:** these use the chat's real model (the one-line answer), then the card's button.
- **#11:** if ADDVET already has an OLIGOVET 1 L product, "1L" must match that pack. Otherwise it must be offered as a new pack.
- **#23:** the renderer measures each stored certificate's HTML (`/v1/cell-crossings`): a vertical rule through a value's row inside its text, or another text it overlaps, is a FAIL.
- **#14:** the API the pages rely on (`/entity-company`) is checked. The switch itself is `useFollowEntityCompany` on the request and certificate pages.

Out of scope, not blocking:
- the FSC engine fix (separate task);
- the UI / language plan;
- pack variants as one product (UI plan).
