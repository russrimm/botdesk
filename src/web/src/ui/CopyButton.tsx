import { useState } from 'react';
import { Button } from './controls';
import { useToast } from './feedback';

/** Copy text to the clipboard with a toast. Never logs the text. */
export function CopyButton({ text, label = 'Copy', size = 'sm' }: { text: string; label?: string; size?: 'sm' | 'md' }) {
  const toast = useToast();
  const [done, setDone] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setDone(true);
      toast.show('Copied.', { tone: 'success' });
      setTimeout(() => setDone(false), 2000);
    } catch {
      toast.show('Couldn’t copy. Select the text and copy it manually.', { tone: 'error' });
    }
  };
  return (
    <Button size={size} icon={done ? 'check' : 'copy'} onClick={() => void copy()}>
      {done ? 'Copied' : label}
    </Button>
  );
}
