pub mod attachments;
pub mod domain;
pub mod http;
pub mod ids;
pub mod orchestrator;
pub mod ws;

pub use attachments::*;
pub use domain::*;
pub use http::*;
pub use ids::*;
pub use orchestrator::*;
pub use ws::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ws_envelope_roundtrips_tagged_snake_case_json() -> Result<(), serde_json::Error> {
        let room_id = RoomId::new();
        assert_eq!(serde_json::to_string(&room_id)?, format!("\"{room_id}\""));
        let envelope = WsEnvelope::new(WsEvent::AlignStart(AlignStartPayload { room_id }));
        let json = serde_json::to_string(&envelope)?;
        assert!(json.contains("\"v\":1"));
        assert!(json.contains("\"type\":\"align_start\""));
        let decoded: WsEnvelope = serde_json::from_str(&json)?;
        assert_eq!(decoded, envelope);
        Ok(())
    }
}
