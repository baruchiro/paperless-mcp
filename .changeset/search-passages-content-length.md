---
"@baruchiro/paperless-mcp": minor
---

Add a `search_passages` tool and report `content_length` on enhanced document results.

`search_passages` returns bounded text passages around full-text hits instead of whole documents, so a client can locate and skim evidence across a corpus without flooding its context. The window is anchored on the server's own highlighted phrase, falling back to the longest matching query term, then to the document head. Each passage carries `id`, `title`, `score`, `highlights`, `offset` and `content_length`.

Each passage carries `content_available`, which is `false` when the fetched document had no content field — so "no text" stays distinguishable from "text not fetched".

Enhanced document results now carry `content_length` — the length of the text the enhancer strips — so callers can plan a read without fetching content first. The field is present whenever the response carried `content`, which includes list and query responses as well as `get_document`. When a caller narrows the fetch with `paperless_filters.fields` to exclude `content`, the field is absent rather than `0`, because a length of zero would claim an empty document.

No existing behaviour changes.
