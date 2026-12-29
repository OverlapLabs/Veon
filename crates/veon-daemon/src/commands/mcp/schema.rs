use serde_json::{Value, json};

pub(super) fn tool_definitions() -> Value {
    json!([
        {
            "name": "veon_find_people",
            "description": "Search teammates on the same Veon server (including local aliases) to find who to call.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Name, handle, or local alias to search." }
                }
            }
        },
        {
            "name": "veon_call",
            "description": "Start one new group discussion with 1–8 teammates. Ask for the question if missing. Share only the reviewed question by default. Never include private chat or source code. The user confirms the recipients and text in Veon Desktop.",
            "inputSchema": {
                "type": "object",
                "required": ["to", "question"],
                "properties": {
                    "to": { "type": "string", "description": "Teammate name, handle, or alias." },
                    "also": { "type":"array", "maxItems":7, "items":{"type":"string", "minLength":1}, "description":"Additional recipients by name, @handle or alias. All see the same discussion." },
                    "recipient_id": { "type": "string", "description": "Optional exact user_id from veon_find_people." },
                    "title": { "type": "string", "description": "Optional room title, derived from the question if omitted." },
                    "question": { "type": "string", "description": "Concrete opening question for the teammate and their agent." },
                    "evidence": { "type": "array", "items": { "type": "string" }, "description": "Concise scrubbed facts found on this side (no secrets or full source)." },
                    "ask": { "type": "array", "items": { "type": "string" }, "description": "Options or points that need a human decision." },
                    "cwd": { "type": "string", "description": "Optional local workspace hint, never published or attached automatically." },
                    "session_id": { "type": "string", "description": "Optional current local agent session ID." }
                }
            }
        },
        {
            "name": "veon_outcome",
            "description": "Pull the latest call state, agreed decision, next steps, and agent facts from a Veon Call back into this session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "call_id": { "type": "string", "description": "Specific call_id or omit / 'latest' for the most recent call." }
                }
            }
        },
        {
            "name": "veon_status",
            "description": "List active outgoing and incoming Veon Calls.",
            "inputSchema": { "type": "object", "properties": {} }
        }
    ])
}
