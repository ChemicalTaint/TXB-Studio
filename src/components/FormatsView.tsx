import React from 'react';
import { ArrowLeft } from 'lucide-react';

interface FormatsViewProps {
  onBack: () => void;
}

const CONTAINER_ROWS = [
  {
    name: 'PS2 TIM2',
    magic: 'TIM2 (0x54 49 4D 32)',
    formats: 'PSMCT32, RGB24, ABGR1555, PSMT8, PSMT4',
    notes: 'Supports CSM1 CLUT unswizzling and automatic 7-bit alpha scaling (0–128 to 0–255).',
  },
  {
    name: 'Xbox Packed Resource (XPR0)',
    magic: 'XPR0 (0x58 50 52 30)',
    formats: 'DXT1/3/5, A8R8G8B8, X8R8G8B8, A1R5G5B5, A4R4G4B4, R5G6B5, P8',
    notes: 'Decodes NV2A D3DTexture 20-byte descriptors and Morton-unswizzles swizzled Xbox textures.',
  },
  {
    name: 'Smilebit Xbox TXRB',
    magic: 'TXRB (0x54 58 52 42)',
    formats: 'Xbox NV2A DXT & Morton-swizzled formats',
    notes: 'Used in GunValkyrie and Panzer Dragoon Orta; scans for embedded XPR0/D3DTexture headers and offers Xbox layout probes.',
  },
  {
    name: 'PS2 TXBP',
    magic: 'TXBP (0x54 58 42 50)',
    formats: 'PSMT8 (0x15), PSMT4 (0x14), RGBA8888 (0x1D)',
    notes: 'Extracts bundled textures from Yakuza/Sega PS2 texture packs with PSMT8/PSMT4 unswizzling and CSM1 CLUT support.',
  },
  {
    name: 'DirectDraw Surface (DDS)',
    magic: 'DDS  (0x44 44 53 20)',
    formats: 'DXT1–DXT5 (BC1–BC3), RGBA/BGRA/RGB565',
    notes: 'Detects standard 128-byte headers, DXT2/DXT4, and DX10 extended headers embedded inside TXB files.',
  },
  {
    name: 'PSP GIM Image',
    magic: 'MIG.00.1PSP',
    formats: 'RGBA8888, RGBA4444, RGBA5551, RGB565, Index4/8, DXT',
    notes: 'Detects swizzle flags and applies 16-byte × 8-row GE unswizzling and DXT block reordering.',
  },
  {
    name: 'Aurora / KotOR TXB',
    magic: '128-byte fixed header',
    formats: 'DXT1, DXT5, RGBA8888, RGB888, L8',
    notes: 'Reads power-of-two header dimensions, mipmap count, and extracts trailing ASCII TXI properties.',
  },
  {
    name: 'Embedded Standard Images',
    magic: 'PNG, JPEG, BMP, TGA',
    formats: '8 / 16 / 24 / 32-bit standard streams',
    notes: 'Carves complete image payloads from inside multi-asset TXB archives and decodes TGA in software.',
  },
  {
    name: 'Unknown / Custom Raw',
    magic: 'Fallback manual mode',
    formats: 'All 17 pixel encodings + CLUT overrides',
    notes: 'Opens unknown binaries directly in the Inspector Overrides panel for live offset and swizzle tuning.',
  },
];

export const FormatsView: React.FC<FormatsViewProps> = ({ onBack }) => {
  return (
    <div className="flex-1 w-full max-w-5xl mx-auto px-6 py-10">
      <button
        type="button"
        onClick={onBack}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-muted hover:text-ink mb-6 cursor-pointer"
      >
        <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
        Back to Extractor
      </button>

      <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-ink">
        Supported TXB Formats &amp; Console Layouts
      </h1>
      <p className="mt-2 text-sm text-ink-muted max-w-2xl leading-relaxed">
        The .txb extension is shared by many game engines across PC, Xbox, PS2, and PSP. TXB Studio scans files in priority order and exposes low-level decoder overrides whenever a custom header is encountered.
      </p>

      <div className="mt-8 border border-line bg-panel overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-line bg-canvas text-xs font-semibold text-ink-muted">
              <th className="py-3 px-4">Container</th>
              <th className="py-3 px-4">Signature</th>
              <th className="py-3 px-4">Supported Pixel Encodings</th>
              <th className="py-3 px-4">Special Handling</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line text-xs">
            {CONTAINER_ROWS.map((row) => (
              <tr key={row.name} className="hover:bg-surface transition-colors">
                <td className="py-3 px-4 font-semibold text-ink whitespace-nowrap">
                  {row.name}
                </td>
                <td className="py-3 px-4 font-mono text-ink-muted whitespace-nowrap">
                  {row.magic}
                </td>
                <td className="py-3 px-4 font-mono text-ink-muted">
                  {row.formats}
                </td>
                <td className="py-3 px-4 text-ink-muted leading-relaxed">
                  {row.notes}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-10 grid grid-cols-1 md:grid-cols-3 gap-px bg-line border border-line">
        <div className="bg-panel p-5">
          <h2 className="text-sm font-semibold text-ink mb-2">PSP 16×8 Unswizzle</h2>
          <p className="text-xs text-ink-muted leading-relaxed">
            PlayStation Portable hardware rearranges texture bytes into 16-byte wide by 8-row tall blocks for cache efficiency. Toggle PSP GE swizzle plus DXT block swap if colors look scrambled on PSP dumps.
          </p>
        </div>
        <div className="bg-panel p-5">
          <h2 className="text-sm font-semibold text-ink mb-2">PS2 CSM1 CLUT</h2>
          <p className="text-xs text-ink-muted leading-relaxed">
            256-color PS2 palettes swap blocks 1 and 2 in every 32-entry group. If an extracted 8-bit indexed texture displays wrong colors, switch CLUT Order between Linear and PS2 CSM1 and toggle 7-bit alpha scaling.
          </p>
        </div>
        <div className="bg-panel p-5">
          <h2 className="text-sm font-semibold text-ink mb-2">Xbox Morton Order</h2>
          <p className="text-xs text-ink-muted leading-relaxed">
            Power-of-two uncompressed Xbox textures interleave X and Y coordinates in Z-order. Use the Xbox Morton option inside the Overrides tab to linearize them before PNG export.
          </p>
        </div>
      </div>
    </div>
  );
};
