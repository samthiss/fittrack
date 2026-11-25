import { useEffect, useRef, useState } from 'react';
import { BrowserMultiFormatReader, BarcodeFormat } from '@zxing/browser';
import { DecodeHintType } from '@zxing/library';
import { useLanguage } from '../i18n/LanguageContext';
import Icon from './Icon';

// Retail products use these 1D formats — narrowing to them (vs. the full QR/PDF417/DataMatrix/
// Aztec/MaxiCode set the reader tries by default) skips wasted decode attempts on every frame.
// TRY_HARDER deliberately left off: it makes the decoder run multiple extra passes per frame
// (rotations, extra thresholding) to squeeze out reads on damaged/blurry barcodes, but on a
// normal retail barcode in reasonable light it mostly just slows down how fast a good frame gets
// recognized — narrowing the format list above already does most of the real speedup.
const HINTS = new Map([
  [
    DecodeHintType.POSSIBLE_FORMATS,
    [BarcodeFormat.EAN_13, BarcodeFormat.EAN_8, BarcodeFormat.UPC_A, BarcodeFormat.UPC_E, BarcodeFormat.CODE_128],
  ],
]);

export default function BarcodeScanner({ onDetected, onClose, status }) {
  const { t } = useLanguage();
  const videoRef = useRef(null);
  const [error, setError] = useState(null);
  // Tant que la caméra n'a pas rendu sa première image, iOS montre la vidéo à sa taille brute au
  // milieu de l'écran avant de l'étirer. Elle reste donc invisible jusqu'à ce qu'elle tourne.
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    const reader = new BrowserMultiFormatReader(HINTS);
    let active = true;
    let controls;

    reader
      .decodeFromConstraints(
        {
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
        },
        videoRef.current,
        (result) => {
          if (result && active) {
            active = false;
            controls?.stop();
            onDetected(result.getText());
          }
        }
      )
      .then((c) => {
        controls = c;
      })
      .catch((e) => setError(t('barcode.cameraError') + e.message));

    return () => {
      active = false;
      controls?.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Plein écran, comme l'appareil photo : dans une fenêtre, la vidéo tenait dans un bandeau de
  // quelques centimètres, trop petit pour viser un code-barre au pouce.
  return (
    <div className="scanner">
      <video
        ref={videoRef}
        className={playing ? 'scanner-video playing' : 'scanner-video'}
        muted
        playsInline
        onPlaying={() => setPlaying(true)}
      />
      <div className="scanner-header">
        <button type="button" className="camera-capture-icon-btn" onClick={onClose} aria-label={t('barcode.close')}>
          <Icon name="x" size={22} color="#fff" />
        </button>
      </div>
      <div className="scanner-frame-wrap">
        {/* Scanning stays fast (see HINTS above) by only reading horizontal barcodes — this
            guide is the trade-off's other half: instead of the decoder trying every angle,
            it asks the user to align the barcode instead. */}
        <div className="scanner-guide">
          <div className="scanner-guide-line" />
        </div>
        <p className="camera-capture-hint">{t('barcode.guideHint')}</p>
        {error && <p className="camera-capture-hint scanner-error">{error}</p>}
        {status && <p className={status.error ? 'camera-capture-hint scanner-error' : 'camera-capture-hint'}>{status.text}</p>}
      </div>
    </div>
  );
}
