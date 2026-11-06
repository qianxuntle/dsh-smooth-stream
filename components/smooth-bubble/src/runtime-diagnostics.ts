/** Bounded structural and rendering metadata, without conversation text. */
export interface RuntimeDiagnostics {
  at: number
  wallpaper?: { active: boolean; fluidReady: boolean; fishReady: boolean }
  wallpaperRender?: Array<{ phase: 'fluid' | 'fish' | 'corners'; atMs: number; windowMs: number;
    samples: number; totalMs: number; maxMs: number }>
  outputWork?: Array<{ atMs: number; duration: number; readMs: number; simulateMs: number; writeMs: number; tasks: number }>
  flows: Array<{ tag: string; display: string; children: number; rows: Array<{
    tag: string; display: string; anchor: boolean; children: number; width: number; height: number
  }> }>
  longFrames: Array<{ at: number; duration: number; blocking: number; layout: number;
    beforeRenderMs?: number; renderMs?: number; beforeStyleMs?: number; scripts: Array<{
    source: string; fn: string; invoker: string; duration: number; forcedLayout: number
  }> }>
}

export function parseRuntimeDiagnostics(value: unknown): RuntimeDiagnostics | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const v = value as RuntimeDiagnostics
  if (!Number.isFinite(v.at) || !Array.isArray(v.flows) || !Array.isArray(v.longFrames)
    || v.flows.length > 4 || v.longFrames.length > 24) return undefined
  const str = (s: unknown): string => typeof s === 'string' ? s.slice(0, 200) : ''
  const num = (n: unknown): number => typeof n === 'number' && Number.isFinite(n) ? n : 0
  return {
    at: v.at,
    ...(v.wallpaper && typeof v.wallpaper === 'object' ? { wallpaper: {
      active: v.wallpaper.active === true,
      fluidReady: v.wallpaper.fluidReady === true,
      fishReady: v.wallpaper.fishReady === true,
    } } : {}),
    ...(Array.isArray(v.wallpaperRender) ? { wallpaperRender: v.wallpaperRender.slice(-12)
      .filter(r => r && ['fluid', 'fish', 'corners'].includes(r.phase)).map(r => ({
        phase: r.phase, atMs: num(r.atMs), windowMs: num(r.windowMs), samples: num(r.samples),
        totalMs: num(r.totalMs), maxMs: num(r.maxMs),
      })) } : {}),
    ...(Array.isArray(v.outputWork) ? { outputWork: v.outputWork.slice(-12).filter(Boolean).map(r => ({
      atMs: num(r.atMs), duration: num(r.duration), readMs: num(r.readMs),
      simulateMs: num(r.simulateMs), writeMs: num(r.writeMs), tasks: num(r.tasks),
    })) } : {}),
    flows: v.flows.filter(f => f && Array.isArray(f.rows)).map(f => ({
      tag: str(f.tag), display: str(f.display), children: num(f.children),
      rows: f.rows.slice(0, 12).filter(Boolean).map(r => ({
        tag: str(r.tag), display: str(r.display), anchor: r.anchor === true,
        children: num(r.children), width: num(r.width), height: num(r.height),
      })),
    })),
    longFrames: v.longFrames.filter(f => f && Array.isArray(f.scripts)).map(f => ({
      at: num(f.at), duration: num(f.duration), blocking: num(f.blocking), layout: num(f.layout),
      beforeRenderMs: num(f.beforeRenderMs), renderMs: num(f.renderMs), beforeStyleMs: num(f.beforeStyleMs),
      scripts: f.scripts.slice(0, 8).filter(Boolean).map(s => ({
        source: str(s.source), fn: str(s.fn), invoker: str(s.invoker),
        duration: num(s.duration), forcedLayout: num(s.forcedLayout),
      })),
    })),
  }
}
