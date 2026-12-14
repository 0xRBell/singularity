import zlib from 'node:zlib';
import {
  Menu,
  nativeImage,
  nativeTheme,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron';
import {
  buildTrayMenuDescriptors,
  buildTrayTooltip,
  createDefaultTrayState,
  renderTrayIconRgba,
  resolveTrayBadgeTone,
  type TrayAction,
  type TrayBadgeTone,
  type TrayMenuItemDescriptor,
  type TrayStateSnapshot,
} from './tray-model';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, Buffer.from(data)]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, Buffer.from(data), crcBuf]);
}

export function encodeRgbaToPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type 0 (None)
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

function createTrayNativeImage(tone: TrayBadgeTone): Electron.NativeImage {
  const useLightStroke = tone !== 'normal' && nativeTheme.shouldUseDarkColors;
  const bitmap = renderTrayIconRgba(tone, { darkIcon: !useLightStroke });
  const png = encodeRgbaToPng(bitmap.width, bitmap.height, bitmap.rgba);
  const img = nativeImage.createFromBuffer(png, { scaleFactor: bitmap.scaleFactor });
  if (bitmap.isTemplate && process.platform === 'darwin') {
    img.setTemplateImage(true);
  }
  return img;
}

function toElectronMenuTemplate(
  descriptors: TrayMenuItemDescriptor[],
  onAction: (action: TrayAction) => void,
): MenuItemConstructorOptions[] {
  return descriptors.map((item): MenuItemConstructorOptions => {
    if (item.kind === 'separator') {
      return { type: 'separator' };
    }
    return {
      id: item.id,
      label: item.label,
      sublabel: item.sublabel,
      enabled: item.enabled ?? true,
      submenu: item.submenu ? toElectronMenuTemplate(item.submenu, onAction) : undefined,
      click: item.action ? () => onAction(item.action!) : undefined,
    };
  });
}

export class SingularityTray {
  private tray: Tray | null = null;
  private state: TrayStateSnapshot;
  private lastTone: TrayBadgeTone | null = null;
  private readonly onAction: (action: TrayAction) => void;

  constructor(daemonPort: number, onAction: (action: TrayAction) => void) {
    this.state = createDefaultTrayState(daemonPort);
    this.onAction = onAction;
  }

  init(): void {
    if (this.tray) return;
    const tone = resolveTrayBadgeTone(this.state);
    this.lastTone = tone;
    this.tray = new Tray(createTrayNativeImage(tone));
    this.refreshUi();

    this.tray.on('click', () => {
      if (process.platform !== 'darwin') {
        this.onAction(
          this.state.windowVisible ? { type: 'hide_window' } : { type: 'show_window' },
        );
      }
    });

    nativeTheme.on('updated', () => {
      if (this.tray) {
        const currentTone = resolveTrayBadgeTone(this.state);
        this.tray.setImage(createTrayNativeImage(currentTone));
      }
    });
  }

  getState(): TrayStateSnapshot {
    return this.state;
  }

  update(patch: Partial<TrayStateSnapshot>): void {
    this.state = { ...this.state, ...patch };
    this.refreshUi();
  }

  private refreshUi(): void {
    if (!this.tray) return;
    const tone = resolveTrayBadgeTone(this.state);
    if (tone !== this.lastTone) {
      this.lastTone = tone;
      this.tray.setImage(createTrayNativeImage(tone));
    }
    this.tray.setToolTip(buildTrayTooltip(this.state));
    const descriptors = buildTrayMenuDescriptors(this.state);
    const menu = Menu.buildFromTemplate(toElectronMenuTemplate(descriptors, this.onAction));
    this.tray.setContextMenu(menu);
  }

  destroy(): void {
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }
}
