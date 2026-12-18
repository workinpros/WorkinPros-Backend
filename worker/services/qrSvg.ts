import { renderSVG } from 'uqr'

/** Scannable QR SVG for representative referral URLs. */
export function qrSvg(text: string): string {
  return renderSVG(text, {
    ecc: 'M',
    border: 4,
    pixelSize: 1,
    whiteColor: '#ffffff',
    blackColor: '#111111',
  })
}
