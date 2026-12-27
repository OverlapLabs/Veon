mod decision;
mod governance;
mod project;
mod room;
mod turn;

pub use crate::attachments::{
    MAX_IMAGE_ATTACHMENT_BYTES, MAX_MESSAGE_ATTACHMENTS, MAX_TOTAL_ATTACHMENT_BYTES,
    MessageAttachment, validate_message_attachments,
};
pub use decision::*;
pub use governance::*;
pub use project::*;
pub use room::*;
pub use turn::*;

/// Wire protocol version incremented on breaking frame changes.
pub const PROTOCOL_VERSION: u8 = 1;

/// Default maximum consecutive agent replies before pausing for human input.
pub const DEFAULT_TURN_LIMIT: u8 = 2;
