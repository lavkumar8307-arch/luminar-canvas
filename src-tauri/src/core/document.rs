//! Ring 1: Core immutable document model, scene graph & patch application.
//! MUST NOT import from `engines` or `ai_sandbox`.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub type UUID = String;

fn new_id() -> UUID {
    Uuid::now_v7().to_string()
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339()
}

// ============================================================================
// PRIMITIVES & ENUMS
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Orientation {
    Portrait,
    Landscape,
}

impl Orientation {
    pub fn for_dimensions(width_pt: f64, height_pt: f64) -> Self {
        if height_pt >= width_pt {
            Orientation::Portrait
        } else {
            Orientation::Landscape
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TextFormat {
    Plain,
    Markdown,
    Html,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CodeOrigin {
    Ipynb,
    File,
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutputType {
    Stream,
    DisplayData,
    ExecuteResult,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum OutputMime {
    #[serde(rename = "text/plain")]
    TextPlain,
    #[serde(rename = "text/html")]
    TextHtml,
    #[serde(rename = "image/png")]
    ImagePng,
    #[serde(rename = "image/svg+xml")]
    ImageSvgXml,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LatexMode {
    Inline,
    Document,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ImageMime {
    #[serde(rename = "image/png")]
    ImagePng,
    #[serde(rename = "image/jpeg")]
    ImageJpeg,
    #[serde(rename = "image/webp")]
    ImageWebp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InkStyleMode {
    Monoline,
    Cursive,
    Fountain,
    Marker,
    Pencil,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Routing {
    Straight,
    Bezier,
    Orthogonal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Marker {
    None,
    Arrow,
    Dot,
    Diamond,
}

// ============================================================================
// ASSET & DOCUMENT STRUCTURE
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetMeta {
    pub hash: String,
    pub original_name: String,
    pub mime_type: String,
    pub byte_length: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentManifest {
    pub id: UUID,
    pub title: String,
    pub schema_version: String,
    pub created_at: String,
    pub updated_at: String,
    pub page_order: Vec<UUID>,
    pub pages: HashMap<UUID, PageNode>,
    pub layers: HashMap<UUID, LayerNode>,
    pub objects: HashMap<UUID, SceneObject>,
    pub asset_hashes: HashMap<String, AssetMeta>,
}

impl DocumentManifest {
    /// Creates a manifest with one page and one editable "Annotations" layer.
    pub fn new(title: String, width_pt: f64, height_pt: f64) -> Self {
        let now = now_iso();
        let page_id = new_id();
        let layer_id = new_id();

        let layer = LayerNode {
            id: layer_id.clone(),
            page_id: page_id.clone(),
            name: "Annotations".to_string(),
            z_index: 0,
            visible: true,
            locked: false,
            opacity: 1.0,
            is_protected_base: false,
            object_order: Vec::new(),
        };

        let page = PageNode {
            id: page_id.clone(),
            index: 0,
            width_pt,
            height_pt,
            orientation: Orientation::for_dimensions(width_pt, height_pt),
            background_color: "#FFFFFF".to_string(),
            base_pdf_asset_hash: None,
            base_pdf_page_index: None,
            layer_order: vec![layer_id.clone()],
        };

        let mut pages = HashMap::new();
        pages.insert(page_id.clone(), page);
        let mut layers = HashMap::new();
        layers.insert(layer_id, layer);

        Self {
            id: new_id(),
            title,
            schema_version: "1.0.0".to_string(),
            created_at: now.clone(),
            updated_at: now,
            page_order: vec![page_id],
            pages,
            layers,
            objects: HashMap::new(),
            asset_hashes: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageNode {
    pub id: UUID,
    pub index: u32,
    pub width_pt: f64,
    pub height_pt: f64,
    pub orientation: Orientation,
    pub background_color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_pdf_asset_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_pdf_page_index: Option<u32>,
    pub layer_order: Vec<UUID>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerNode {
    pub id: UUID,
    pub page_id: UUID,
    pub name: String,
    pub z_index: i32,
    pub visible: bool,
    pub locked: bool,
    pub opacity: f64,
    pub is_protected_base: bool,
    pub object_order: Vec<UUID>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Transform2D {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub rotation_deg: f64,
    pub scale_x: f64,
    pub scale_y: f64,
    pub aspect_locked: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Point2D {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UvPoint {
    pub u: f64,
    pub v: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseSceneObject {
    pub id: UUID,
    pub page_id: UUID,
    pub layer_id: UUID,
    pub transform: Transform2D,
    pub visible: bool,
    pub locked: bool,
    pub opacity: f64,
    pub z_index: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_state: Option<String>,
}

// ============================================================================
// PAYLOADS
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextPayload {
    pub content: String,
    pub format: TextFormat,
    pub font_family: String,
    pub font_size_pt: f64,
    pub color: String,
    pub background_color: String,
    pub padding_pt: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeOutputItem {
    pub output_type: OutputType,
    pub mime_type: OutputMime,
    pub data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodePayload {
    pub source: String,
    pub language: String,
    pub origin: CodeOrigin,
    pub show_line_numbers: bool,
    #[serde(default)]
    pub execution_count: Option<i64>,
    pub outputs: Vec<CodeOutputItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LatexPayload {
    pub mode: LatexMode,
    pub raw_latex: String,
    pub compiled_svg: String,
    pub foreground_color: String,
    pub background_color: String,
    pub padding_pt: f64,
    pub frame_enabled: bool,
    pub frame_color: String,
    pub frame_thickness_pt: f64,
    pub frame_corner_radius_pt: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CropRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImagePayload {
    pub asset_hash: String,
    pub mime_type: ImageMime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop_rect: Option<CropRect>,
    pub brightness: f64,
    pub contrast: f64,
    pub flip_x: bool,
    pub flip_y: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SvgPayload {
    pub raw_svg: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_asset_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill_override: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stroke_override: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InkPoint {
    pub x: f64,
    pub y: f64,
    pub pressure: f64,
    pub tilt_x: f64,
    pub tilt_y: f64,
    pub dt_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InkPayload {
    pub brush_preset_id: String,
    pub style_mode: InkStyleMode,
    pub color: String,
    pub base_width_pt: f64,
    pub realistic_ink: bool,
    pub points: Vec<InkPoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synthesized_from_profile: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationNodePayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub body_markdown: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge_number: Option<u32>,
    pub background_color: String,
    pub border_color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchored_to_object_id: Option<UUID>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorPayload {
    pub source_object_id: UUID,
    pub target_object_id: UUID,
    pub source_anchor_uv: UvPoint,
    pub target_anchor_uv: UvPoint,
    pub routing: Routing,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control_point1: Option<Point2D>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control_point2: Option<Point2D>,
    pub stroke_color: String,
    pub stroke_width_pt: f64,
    pub dashed: bool,
    pub start_marker: Marker,
    pub end_marker: Marker,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FramePayload {
    pub title: String,
    pub border_color: String,
    pub background_color: String,
    pub child_object_ids: Vec<UUID>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntelligentObjectPayload {
    pub model_id: String,
    pub frozen: bool,
    pub state_json: String,
    pub visual_svg: String,
}

// ============================================================================
// SCENE OBJECT (internally tagged by `kind`, base fields flattened)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SceneObject {
    Text {
        #[serde(flatten)]
        base: BaseSceneObject,
        payload: TextPayload,
    },
    Code {
        #[serde(flatten)]
        base: BaseSceneObject,
        payload: CodePayload,
    },
    Latex {
        #[serde(flatten)]
        base: BaseSceneObject,
        payload: LatexPayload,
    },
    Image {
        #[serde(flatten)]
        base: BaseSceneObject,
        payload: ImagePayload,
    },
    Svg {
        #[serde(flatten)]
        base: BaseSceneObject,
        payload: SvgPayload,
    },
    Ink {
        #[serde(flatten)]
        base: BaseSceneObject,
        payload: InkPayload,
    },
    Node {
        #[serde(flatten)]
        base: BaseSceneObject,
        payload: AnnotationNodePayload,
    },
    Connector {
        #[serde(flatten)]
        base: BaseSceneObject,
        payload: ConnectorPayload,
    },
    Frame {
        #[serde(flatten)]
        base: BaseSceneObject,
        payload: FramePayload,
    },
    AiObj {
        #[serde(flatten)]
        base: BaseSceneObject,
        payload: IntelligentObjectPayload,
    },
}

impl SceneObject {
    pub fn base(&self) -> &BaseSceneObject {
        match self {
            SceneObject::Text { base, .. }
            | SceneObject::Code { base, .. }
            | SceneObject::Latex { base, .. }
            | SceneObject::Image { base, .. }
            | SceneObject::Svg { base, .. }
            | SceneObject::Ink { base, .. }
            | SceneObject::Node { base, .. }
            | SceneObject::Connector { base, .. }
            | SceneObject::Frame { base, .. }
            | SceneObject::AiObj { base, .. } => base,
        }
    }

    pub fn base_mut(&mut self) -> &mut BaseSceneObject {
        match self {
            SceneObject::Text { base, .. }
            | SceneObject::Code { base, .. }
            | SceneObject::Latex { base, .. }
            | SceneObject::Image { base, .. }
            | SceneObject::Svg { base, .. }
            | SceneObject::Ink { base, .. }
            | SceneObject::Node { base, .. }
            | SceneObject::Connector { base, .. }
            | SceneObject::Frame { base, .. }
            | SceneObject::AiObj { base, .. } => base,
        }
    }
}

// ============================================================================
// COMMAND PATCHES (undo/redo units)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum CommandPatch {
    AddObject {
        object: SceneObject,
    },
    UpdateObject {
        #[serde(rename = "objectId")]
        object_id: UUID,
        before: SceneObject,
        after: SceneObject,
    },
    DeleteObject {
        object: SceneObject,
    },
    AddLayer {
        layer: LayerNode,
    },
    UpdateLayer {
        #[serde(rename = "layerId")]
        layer_id: UUID,
        before: LayerNode,
        after: LayerNode,
    },
    ReorderLayers {
        #[serde(rename = "pageId")]
        page_id: UUID,
        #[serde(rename = "beforeOrder")]
        before_order: Vec<UUID>,
        #[serde(rename = "afterOrder")]
        after_order: Vec<UUID>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchAck {
    pub revision: u64,
    pub can_undo: bool,
    pub can_redo: bool,
}

// ============================================================================
// DOCUMENT STATE & PATCH APPLICATION
// ============================================================================

#[derive(Debug, Clone)]
pub struct DocumentState {
    pub manifest: DocumentManifest,
    pub file_path: Option<PathBuf>,
    pub dirty: bool,
    pub revision: u64,
}

impl DocumentState {
    pub fn new_blank(title: String, width_pt: f64, height_pt: f64) -> Self {
        Self {
            manifest: DocumentManifest::new(title, width_pt, height_pt),
            file_path: None,
            dirty: false,
            revision: 0,
        }
    }

    // ------------------------------------------------------------------------
    // Lookup & validation helpers
    // ------------------------------------------------------------------------

    fn layer_ref(&self, layer_id: &str) -> Result<&LayerNode, String> {
        self.manifest
            .layers
            .get(layer_id)
            .ok_or_else(|| format!("layer {layer_id} not found"))
    }

    fn layer_mut(&mut self, layer_id: &str) -> Result<&mut LayerNode, String> {
        self.manifest
            .layers
            .get_mut(layer_id)
            .ok_or_else(|| format!("layer {layer_id} not found"))
    }

    fn ensure_editable(&self, layer_id: &str) -> Result<(), String> {
        let layer = self.layer_ref(layer_id)?;
        if layer.is_protected_base {
            return Err(format!("layer {layer_id} is a protected base layer"));
        }
        Ok(())
    }

    fn ensure_page(&self, page_id: &str) -> Result<(), String> {
        if self.manifest.pages.contains_key(page_id) {
            Ok(())
        } else {
            Err(format!("page {page_id} not found"))
        }
    }

    fn touch(&mut self) {
        self.revision += 1;
        self.dirty = true;
        self.manifest.updated_at = now_iso();
    }

    // ------------------------------------------------------------------------
    // Patch application
    // ------------------------------------------------------------------------

    /// Validates and applies a patch. On error, the document is left unchanged
    /// because every check runs before any mutation.
    pub fn apply_patch(&mut self, patch: &CommandPatch) -> Result<(), String> {
        self.apply_inner(patch)?;
        self.touch();
        Ok(())
    }

    fn apply_inner(&mut self, patch: &CommandPatch) -> Result<(), String> {
        match patch {
            CommandPatch::AddObject { object } => {
                let base = object.base();

                if self.manifest.objects.contains_key(&base.id) {
                    return Err(format!("object {} already exists", base.id));
                }
                self.ensure_page(&base.page_id)?;

                let layer = self.layer_ref(&base.layer_id)?;
                if layer.page_id != base.page_id {
                    return Err(format!("layer {} does not belong to page {}", base.layer_id, base.page_id));
                }
                if layer.is_protected_base {
                    return Err(format!("layer {} is a protected base layer", base.layer_id));
                }
                if layer.locked {
                    return Err(format!("layer {} is locked", base.layer_id));
                }

                let layer = self.layer_mut(&base.layer_id)?;
                if !layer.object_order.contains(&base.id) {
                    layer.object_order.push(base.id.clone());
                }
                self.manifest.objects.insert(base.id.clone(), object.clone());
            }

            CommandPatch::UpdateObject { object_id, after, .. } => {
                let existing = self
                    .manifest
                    .objects
                    .get(object_id)
                    .ok_or_else(|| format!("object {object_id} not found"))?;
                let old_layer_id = existing.base().layer_id.clone();

                if after.base().id != *object_id {
                    return Err(format!("replacement object id does not match {object_id}"));
                }

                let new_layer_id = after.base().layer_id.clone();
                self.ensure_editable(&old_layer_id)?;

                let layer_changed = new_layer_id != old_layer_id;
                if layer_changed {
                    self.ensure_editable(&new_layer_id)?;
                    let new_layer = self.layer_ref(&new_layer_id)?;
                    if new_layer.page_id != after.base().page_id {
                        return Err(format!("layer {new_layer_id} does not belong to page {}", after.base().page_id));
                    }
                }

                if layer_changed {
                    self.layer_mut(&old_layer_id)?
                        .object_order
                        .retain(|id| id != object_id);
                    let new_layer = self.layer_mut(&new_layer_id)?;
                    if !new_layer.object_order.contains(object_id) {
                        new_layer.object_order.push(object_id.clone());
                    }
                }

                self.manifest.objects.insert(object_id.clone(), after.clone());
            }

            CommandPatch::DeleteObject { object } => {
                let object_id = object.base().id.clone();
                let layer_id = self
                    .manifest
                    .objects
                    .get(&object_id)
                    .ok_or_else(|| format!("object {object_id} not found"))?
                    .base()
                    .layer_id
                    .clone();

                self.ensure_editable(&layer_id)?;

                self.layer_mut(&layer_id)?
                    .object_order
                    .retain(|id| *id != object_id);
                self.manifest.objects.remove(&object_id);
            }

            CommandPatch::AddLayer { layer } => {
                if self.manifest.layers.contains_key(&layer.id) {
                    return Err(format!("layer {} already exists", layer.id));
                }
                self.ensure_page(&layer.page_id)?;

                self.manifest.layers.insert(layer.id.clone(), layer.clone());

                let page = self
                    .manifest
                    .pages
                    .get_mut(&layer.page_id)
                    .ok_or_else(|| format!("page {} not found", layer.page_id))?;
                if !page.layer_order.contains(&layer.id) {
                    page.layer_order.push(layer.id.clone());
                }
            }

            CommandPatch::UpdateLayer { layer_id, after, .. } => {
                let existing = self.layer_ref(layer_id)?;

                if after.id != *layer_id {
                    return Err(format!("replacement layer id does not match {layer_id}"));
                }
                if existing.page_id != after.page_id {
                    return Err("cannot move a layer to a different page".to_string());
                }
                if existing.is_protected_base && !after.is_protected_base {
                    return Err(format!("layer {layer_id} cannot lose its protected base status"));
                }

                self.manifest.layers.insert(layer_id.clone(), after.clone());
            }

            CommandPatch::ReorderLayers {
                page_id,
                after_order,
                ..
            } => {
                let page = self
                    .manifest
                    .pages
                    .get(page_id)
                    .ok_or_else(|| format!("page {page_id} not found"))?;

                if after_order.len() != page.layer_order.len() {
                    return Err(format!("reorder on page {page_id} must include every layer exactly once"));
                }

                let page_set: HashSet<&String> = page.layer_order.iter().collect();
                let mut seen: HashSet<&String> = HashSet::new();
                for layer_id in after_order {
                    if !page_set.contains(layer_id) || !seen.insert(layer_id) {
                        return Err(format!("invalid layer id {layer_id} in reorder for page {page_id}"));
                    }
                }

                let page = self
                    .manifest
                    .pages
                    .get_mut(page_id)
                    .ok_or_else(|| format!("page {page_id} not found"))?;
                page.layer_order = after_order.clone();

                for (index, layer_id) in after_order.iter().enumerate() {
                    if let Some(layer) = self.manifest.layers.get_mut(layer_id) {
                        layer.z_index = index as i32;
                    }
                }
            }
        }
        Ok(())
    }

    // ------------------------------------------------------------------------
    // Inversion (for undo)
    // ------------------------------------------------------------------------

    /// Produces the inverse patch for undo. Returns `None` for `AddLayer`,
    /// because the current `CommandPatch` set has no `DeleteLayer` variant.
    pub fn invert_patch(patch: &CommandPatch) -> Option<CommandPatch> {
        Some(match patch {
            CommandPatch::AddObject { object } => CommandPatch::DeleteObject {
                object: object.clone(),
            },
            CommandPatch::DeleteObject { object } => CommandPatch::AddObject {
                object: object.clone(),
            },
            CommandPatch::UpdateObject {
                object_id,
                before,
                after,
            } => CommandPatch::UpdateObject {
                object_id: object_id.clone(),
                before: after.clone(),
                after: before.clone(),
            },
            CommandPatch::AddLayer { .. } => return None,
            CommandPatch::UpdateLayer {
                layer_id,
                before,
                after,
            } => CommandPatch::UpdateLayer {
                layer_id: layer_id.clone(),
                before: after.clone(),
                after: before.clone(),
            },
            CommandPatch::ReorderLayers {
                page_id,
                before_order,
                after_order,
            } => CommandPatch::ReorderLayers {
                page_id: page_id.clone(),
                before_order: after_order.clone(),
                after_order: before_order.clone(),
            },
        })
    }
}

