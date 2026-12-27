---
description: Get search volumes, and the traffic and backlinks of any site, with DataForSEO.
---

# Paid data

No free source gives search volumes, or the traffic and full backlinks of other sites. These commands use [DataForSEO](https://dataforseo.com), billed per request without subscription. Set `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD`; the cost of each run is in the report.

| Command | Data |
|---|---|
| `paid:keywords [keywords...]` | Volume, difficulty, CPC (`--location France --lang fr`) |
| `paid:organic <domain>` | Keywords and estimated traffic of any site |
| `paid:competitors <domain>` | Sites ranking for the same keywords |
| `paid:backlinks <domain>` | Backlinks with anchor, follow and date |
| `paid:mentions <keyword>` | Pages mentioning a brand or a topic |
