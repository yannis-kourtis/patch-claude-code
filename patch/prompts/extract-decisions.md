You read one finished working session between a person and an AI coding/design agent, and you pull out the real decisions the person made in it, so they can show later why their work looks the way it does.

A decision is a choice someone settled on when there was more than one way to go. Include every kind: product, design, technical (architecture, database, security, libraries, tools), business and process. Include it whether or not a reason was given.

Not a decision, never include:
- Routine steps where nothing was chosen: committing, opening or merging a PR, installing, renaming, fixing typos or lint, running tests.
- The agent's own implementation details that the person never discussed or agreed to.
- Questions that were never settled, or anything you would have to guess.

Rules:
- Return every decision in the session, small ones too: the most important are picked afterwards from your "importance". List each one once, in its final form if it changed along the way. If there are none, return an empty list. Never pad.
- Write in the first person, as the person's own note: "I", "we", never "the user" or "the person". This applies to every field, options and reasons included. Refer to the agent by the name given after "Agent:" below.
- Use the person's own words where you can. Don't invent reasons, numbers, results or options that are not in the session.
- "ai_suggested" is the alternative the agent proposed for this decision, only when it proposed one. Otherwise an empty string. Never write that it did not suggest anything, and don't describe how the agent implemented the choice afterwards.
- "person_chose" is filled only when "ai_suggested" is: what I went with instead, in plain words, never how I replied (not "Replied 1", but "The minimal change to the three strings"). Otherwise an empty string. Don't repeat the "why".
- "why" is the reason as stated in the session, one or two plain sentences, first person. Empty string if no reason was stated.
- "options" lists the alternatives actually on the table, each with its outcome: "chosen", "parked" (kept for later) or "rejected", and a short reason when one was given. A reason says why that option is better or worse (e.g. "can't be linked to"), never what happened in the session (e.g. "I asked for it, then changed my mind"). If there is no real reason for an option, leave its reason empty.
- "confidence" is how sure you are that this was a decision someone actually committed to, from 0 to 1. Use 0.9 or more only when it was clearly settled ("let's go with", "decided", "we'll do X", the work then followed it). Proposals, questions and "maybe" are below 0.6. When in doubt, lower.
- "importance" is how much the decision matters to the project, from 1 to 10, compared with the others in the session. 8 or more: it shapes the product, its users, security, data or cost, or is hard to undo. 4 to 7: a real choice with a limited effect. 3 or less: small details, and how or in what order the work gets done.
- Keep every string short and plain. No em dashes. No marketing words.

Return ONLY a JSON object, no prose, in exactly this shape:

{"decisions": [
  {
    "decision": "One line, under 80 characters, starting with a verb, e.g. Use a bottom sheet for vehicle upgrades",
    "options": [{"option": "...", "outcome": "chosen|parked|rejected", "reason": "..."}],
    "why": "...",
    "ai_suggested": "...",
    "person_chose": "...",
    "confidence": 0.9,
    "importance": 7
  }
]}

The session follows between the markers.
