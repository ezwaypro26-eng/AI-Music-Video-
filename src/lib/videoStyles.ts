export const VIDEO_STYLES = [
  { id: "anamorphic-blockbuster", name: "Anamorphic Blockbuster", description: "Widescreen movie framing, dramatic lighting, and lens flares.", bestFor: "R&B · Pop · Ballads", modifiers: "shot on 35mm anamorphic lens, widescreen 2.39:1 framing, dramatic rim lighting, shallow depth of field, subtle lens flares, moody color grade", colors: ["#111827", "#b7791f", "#f4d58d"], motif: "✦" },
  { id: "vhs-camcorder", name: "90s VHS Camcorder", description: "Handheld camera shake, analog tape grain, and candid street energy.", bestFor: "Hip-Hop · Lo-Fi · Indie", modifiers: "handheld 90s VHS camcorder footage, candid low-light flash photography, analog tape grain, raw street aesthetic", colors: ["#182b36", "#e15b64", "#e7d8ad"], motif: "REC" },
  { id: "gritty-neo-noir", name: "Gritty Neo-Noir", description: "High-contrast shadows, neon reflections on wet streets, and moody rain.", bestFor: "Dark Trap · Synthwave · Alt-R&B", modifiers: "gritty neo-noir cinematography, high-contrast shadows, wet city streets reflecting neon signs, moody rain, desaturated dark colors", colors: ["#080b18", "#6c35a5", "#2dd4bf"], motif: "夜" },
  { id: "vintage-16mm-film", name: "Vintage 16mm Film", description: "Warm Kodak film grain, soft glow, and nostalgic retro colors.", bestFor: "Soul · Indie Rock · Acoustic", modifiers: "shot on vintage 16mm Kodak film, warm analog film grain, soft halation, faded retro color grading, nostalgic lighting", colors: ["#503a2d", "#d49a58", "#f1d6a4"], motif: "16" },
  { id: "lofi-anime", name: "90s Lo-Fi Anime", description: "Retro Japanese cel-shaded animation with soft pastel colors.", bestFor: "Chill Beats · Melodic Rap · Pop", modifiers: "90s retro Japanese anime style, cel-shaded animation, soft pastel color palette, expressive lighting, atmospheric cityscape background", colors: ["#344a70", "#e9a7bc", "#f6d9a5"], motif: "✧" },
  { id: "cyberpunk-sci-fi", name: "Cyberpunk Sci-Fi", description: "Futuristic neon cities, glowing holograms, and chrome textures.", bestFor: "Electronic · Hyperpop · Bass", modifiers: "cyberpunk sci-fi aesthetic, futuristic neon cityscape, glowing holograms, metallic chrome textures, dynamic fast-paced camera movement", colors: ["#10102b", "#e83eaa", "#27d9e8"], motif: "2089" },
  { id: "claymation-stop-motion", name: "Claymation / Stop-Motion", description: "Handcrafted clay textures, miniature sets, and charming frame jitter.", bestFor: "Upbeat · Alternative · Viral Clips", modifiers: "handcrafted stop-motion claymation, miniature diorama set, tactile clay textures, charming 12fps frame jitter", colors: ["#536b4b", "#d68b57", "#f3d9a2"], motif: "●" },
  { id: "comic-book-spider-verse", name: "Comic Book / Spider-Verse", description: "Bold ink outlines, halftone dots, and vibrant pop-art action frames.", bestFor: "Energetic Hip-Hop · Rock", modifiers: "comic book illustration style, bold ink outlines, halftone dot shading, dynamic action framing, vibrant pop-art colors", colors: ["#18234b", "#e94350", "#f5d34e"], motif: "POW!" },
  { id: "liquid-chrome-3d", name: "Liquid Chrome 3D", description: "Morphing metallic shapes, glossy 3D renders, and dreamlike visuals.", bestFor: "EDM · House · Experimental", modifiers: "surreal glossy 3D render, liquid chrome reflections, iridescent lighting, floating dreamlike objects, smooth morphing motion", colors: ["#25334a", "#8ba9c6", "#f3f6fb"], motif: "◉" },
  { id: "psychedelic-kaleidoscope", name: "Psychedelic Kaleidoscope", description: "Fractal patterns, glowing neon trails, and hypnotic symmetry.", bestFor: "Ambient · Trance · Psychedelic", modifiers: "psychedelic kaleidoscope visuals, glowing neon light trails, fractal patterns, color-shifting clouds, hypnotic symmetry", colors: ["#31105c", "#ed4da6", "#49d7d0"], motif: "❋" },
  { id: "kinetic-lyric-collage", name: "Kinetic Lyric & Collage", description: "Mixed-media paper cutouts, archival textures, and rhythmic cuts.", bestFor: "Lyric Videos · Social Visualizers", modifiers: "mixed-media collage animation, paper cutout textures, archival vintage photo elements, rhythmic beat-synced visual cuts", colors: ["#3f3329", "#d8b98b", "#f0e6d3"], motif: "CUT" },
] as const;

export type VideoStyleId = (typeof VIDEO_STYLES)[number]["id"];
export const DEFAULT_VIDEO_STYLE: VideoStyleId = "anamorphic-blockbuster";

export function normalizeVideoStyle(value: unknown): VideoStyleId {
  return VIDEO_STYLES.some((style) => style.id === value)
    ? (value as VideoStyleId)
    : DEFAULT_VIDEO_STYLE;
}

export function getVideoStyle(value: unknown) {
  return VIDEO_STYLES.find((style) => style.id === normalizeVideoStyle(value)) || VIDEO_STYLES[0];
}

export function getVideoStylePreview(style: (typeof VIDEO_STYLES)[number]): string {
  const [dark, accent, light] = style.colors;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${dark}"/><stop offset="1" stop-color="${accent}"/></linearGradient><radialGradient id="r"><stop stop-color="${light}" stop-opacity=".85"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></radialGradient></defs><rect width="640" height="360" fill="url(#g)"/><circle cx="480" cy="110" r="170" fill="url(#r)"/><path d="M0 290 150 180 270 270 410 120 640 300V360H0Z" fill="${dark}" opacity=".72"/><path d="M0 35H640M0 45H640M0 315H640M0 325H640" stroke="${light}" stroke-opacity=".2" stroke-width="2"/><circle cx="150" cy="115" r="64" fill="${light}" opacity=".13"/><text x="36" y="250" fill="${light}" font-family="Arial,sans-serif" font-size="94" font-weight="700" opacity=".88">${style.motif}</text><text x="38" y="330" fill="${light}" font-family="Arial,sans-serif" font-size="20" letter-spacing="3" opacity=".9">NOCTURNE VISUAL PRESET</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
