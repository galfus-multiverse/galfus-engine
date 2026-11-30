use crate::error::{GpuError, GpuResult};
use crate::types::GpuPresentMode;
use glam::UVec2;

/// Manages a `wgpu::Surface` and its active swapchain configuration for a window.
pub struct GpuSurface {
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    view_format: wgpu::TextureFormat,
    supported_present_modes: Vec<wgpu::PresentMode>,
    size: UVec2,
}

fn resolve_surface_formats(
    supported_formats: &[wgpu::TextureFormat],
) -> (
    wgpu::TextureFormat,
    wgpu::TextureFormat,
    Vec<wgpu::TextureFormat>,
) {
    let surface_format = supported_formats
        .iter()
        .copied()
        .find(|f| f.is_srgb())
        .unwrap_or_else(|| {
            supported_formats
                .first()
                .copied()
                .unwrap_or(wgpu::TextureFormat::Bgra8UnormSrgb)
        });
    let view_format = surface_format.add_srgb_suffix();
    let view_formats = if view_format != surface_format {
        vec![view_format]
    } else {
        vec![]
    };
    (surface_format, view_format, view_formats)
}

impl GpuSurface {
    /// Creates and configures a new `GpuSurface` for a window or canvas.
    pub fn new(
        surface: wgpu::Surface<'static>,
        adapter: &wgpu::Adapter,
        device: &wgpu::Device,
        width: u32,
        height: u32,
        present_mode: GpuPresentMode,
    ) -> GpuResult<Self> {
        let caps = surface.get_capabilities(adapter);
        let (format, view_format, view_formats) = resolve_surface_formats(&caps.formats);

        let width = width.max(1);
        let height = height.max(1);
        let resolved_present_mode = present_mode.resolve(&caps.present_modes);

        let config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format,
            width,
            height,
            present_mode: resolved_present_mode,
            desired_maximum_frame_latency: 1,
            alpha_mode: caps.alpha_modes[0],
            view_formats,
        };

        surface.configure(device, &config);

        Ok(Self {
            surface,
            config,
            view_format,
            supported_present_modes: caps.present_modes,
            size: UVec2::new(width, height),
        })
    }

    /// Resizes the swapchain surface to match window dimensions.
    pub fn resize(&mut self, device: &wgpu::Device, width: u32, height: u32) {
        let width = width.max(1);
        let height = height.max(1);

        if self.config.width == width && self.config.height == height {
            return;
        }

        self.config.width = width;
        self.config.height = height;
        self.size = UVec2::new(width, height);
        self.surface.configure(device, &self.config);
    }

    /// Updates the swapchain presentation mode.
    pub fn set_present_mode(&mut self, device: &wgpu::Device, present_mode: GpuPresentMode) {
        self.config.present_mode = present_mode.resolve(&self.supported_present_modes);
        self.surface.configure(device, &self.config);
    }

    /// Acquires the next swapchain texture for rendering and presentation.
    pub fn acquire_current_texture(&self) -> GpuResult<wgpu::SurfaceTexture> {
        let _span = galfus_core::diagnostics::SpanGuard::new(
            galfus_core::diagnostics::tags::GPU,
            "gpu.surface_acquire",
        );
        self.surface.get_current_texture().map_err(|e| {
            let (code, severity) = match &e {
                wgpu::SurfaceError::OutOfMemory => (
                    galfus_core::EngineErrorCode::GpuOutOfMemory,
                    galfus_core::EngineErrorSeverity::Fatal,
                ),
                wgpu::SurfaceError::Outdated | wgpu::SurfaceError::Timeout => (
                    galfus_core::EngineErrorCode::GpuSurfaceError,
                    galfus_core::EngineErrorSeverity::Warning,
                ),
                wgpu::SurfaceError::Lost | wgpu::SurfaceError::Other => (
                    galfus_core::EngineErrorCode::GpuSurfaceError,
                    galfus_core::EngineErrorSeverity::Error,
                ),
            };
            let msg = format!("Swapchain acquire failed: {e}");
            galfus_core::push_engine_error(
                code,
                galfus_core::EngineErrorSource::Gpu,
                severity,
                msg.clone(),
            );
            GpuError::SurfaceTextureAcquisitionFailed(msg)
        })
    }

    /// Creates a `wgpu::TextureView` for an acquired swapchain texture using the resolved sRGB view format.
    pub fn create_texture_view(&self, texture: &wgpu::Texture) -> wgpu::TextureView {
        texture.create_view(&wgpu::TextureViewDescriptor {
            format: Some(self.view_format),
            ..Default::default()
        })
    }

    /// Returns the render-target view format (preferring sRGB even when the underlying swapchain format is linear).
    pub fn format(&self) -> wgpu::TextureFormat {
        self.view_format
    }

    /// Returns current dimensions in physical pixels.
    pub fn size(&self) -> UVec2 {
        self.size
    }

    /// Returns a reference to the inner `wgpu::Surface`.
    pub fn raw_surface(&self) -> &wgpu::Surface<'static> {
        &self.surface
    }
}

#[cfg(test)]
mod tests {
    use super::resolve_surface_formats;

    #[test]
    fn prefers_native_srgb_surface_without_extra_view_formats() {
        let (surface_fmt, view_fmt, view_formats) = resolve_surface_formats(&[
            wgpu::TextureFormat::Bgra8Unorm,
            wgpu::TextureFormat::Bgra8UnormSrgb,
        ]);
        assert_eq!(surface_fmt, wgpu::TextureFormat::Bgra8UnormSrgb);
        assert_eq!(view_fmt, wgpu::TextureFormat::Bgra8UnormSrgb);
        assert!(view_formats.is_empty());
    }

    #[test]
    fn adds_srgb_view_format_for_linear_webgpu_swapchain() {
        let (surface_fmt, view_fmt, view_formats) =
            resolve_surface_formats(&[wgpu::TextureFormat::Bgra8Unorm]);
        assert_eq!(surface_fmt, wgpu::TextureFormat::Bgra8Unorm);
        assert_eq!(view_fmt, wgpu::TextureFormat::Bgra8UnormSrgb);
        assert_eq!(view_formats, vec![wgpu::TextureFormat::Bgra8UnormSrgb]);

        let (rgba_surface, rgba_view, rgba_views) =
            resolve_surface_formats(&[wgpu::TextureFormat::Rgba8Unorm]);
        assert_eq!(rgba_surface, wgpu::TextureFormat::Rgba8Unorm);
        assert_eq!(rgba_view, wgpu::TextureFormat::Rgba8UnormSrgb);
        assert_eq!(rgba_views, vec![wgpu::TextureFormat::Rgba8UnormSrgb]);
    }

    #[test]
    fn leaves_non_srgb_capable_formats_unchanged() {
        let (surface_fmt, view_fmt, view_formats) =
            resolve_surface_formats(&[wgpu::TextureFormat::Rgba16Float]);
        assert_eq!(surface_fmt, wgpu::TextureFormat::Rgba16Float);
        assert_eq!(view_fmt, wgpu::TextureFormat::Rgba16Float);
        assert!(view_formats.is_empty());
    }
}
