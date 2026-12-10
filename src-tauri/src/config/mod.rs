pub mod model;
pub mod store;

pub use model::{
    AgentLink, CanvasPanel, CanvasView, Config, LayoutNode, PaneSpec, ShellProfile, SplitDir,
    Workspace,
};
pub use store::{config_path, ConfigStore, LoadOutcome};
