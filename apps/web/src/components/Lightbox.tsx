import { X } from 'lucide-react';
import { Modal } from './ui';

export interface LightboxProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  url: string | null;
  title: string;
  footer?: React.ReactNode;
}

/** 大图弹窗：按需加载原图预览，不在画布上预取。 */
export function Lightbox({ open, onOpenChange, url, title, footer }: LightboxProps) {
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={title} wide>
      <div className="flex max-h-[65vh] items-center justify-center overflow-auto rounded border border-line bg-canvas-2">
        {url ? <img src={url} alt={title} className="max-h-[62vh] max-w-full object-contain" /> : null}
      </div>
      {footer ? <div className="mt-3 flex flex-wrap items-center gap-2">{footer}</div> : null}
    </Modal>
  );
}
