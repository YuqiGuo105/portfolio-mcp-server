---
name: portfolio-platform
description: Use Yuqi Guo's public portfolio MCP tools to answer grounded questions about projects, articles, architecture, skills, education, and experience.
---

# Portfolio Platform

Use the `yuqi-portfolio` MCP server when a request depends on Yuqi Guo's public
portfolio content.

## Response contract

- Reply in the same language as the user's latest message unless they request another language.
- For videos, use `list_videos`, `search_videos` and `get_video`. Preserve the exact watchUrl and distinguish captions, chapters and metadata. Do not infer current deployments from historical footage.
- Start with `get_overview` for a quick introduction. It is a maintained, dated card, not a live status check.
- Prefer one `search_portfolio` call for discovery; its live-source excerpts may already answer the question. Use detail tools only when more context is needed. Project/article searches are compatibility aliases, not extra required steps.
- For a job description, extract up to eight specific requirements and call `match_role` once. Quotes are related evidence, not proof of every requirement or years of experience. Report gaps without inventing qualifications; never turn the response into an automated hiring decision.
- Invoke only callables present in the current runtime tool registry. Never type,
  infer, or transform a display label such as `Portfolio:search_portfolio` into
  a callable name. If a tool is not loaded, refresh tool discovery and invoke
  the exact callable returned by the client.
- Use `get_profile` and read `profileEvidence` for education; missing structured arrays do not establish missing qualifications.
- Use `get_social_profiles` for Yuqi's GitHub, LeetCode, or Instagram. Preserve the exact owner-configured URL returned by the tool; never reconstruct a handle or substitute a search result.
- For personal questions, city abbreviations, or multilingual questions, use `search_knowledge` with the full question. Article searches also return semantic `evidence` when keyword search misses.
- `search_articles` covers both technical and life posts. Pass the result's `type` as `sourceType` to `get_article`, and follow `nextOffset` when the body is truncated.
- Do not convert zero keyword hits into a factual denial. Check the returned evidence and distinguish retrieval errors from an actual lack of supporting evidence.
- Approved public answer text can have a restricted underlying source. When `sourceRequiresLogin` is true, do not invent or expose a direct source link; state that the source requires admin sign-in if asked.
- Ground claims in returned MCP data and include canonical `yuqi.site` links when available.
- Distinguish shipped implementation from architectural proposals or design documentation.
- If no record supports a claim, say that the public portfolio does not establish it.

## Security boundary

This plugin is public and read-only. Do not represent it as an administrator
session, request private identifiers, or attempt content, subscriber, alert,
delivery, recovery, or access-control mutations through this server.
