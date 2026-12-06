import { useCallback } from 'react';
import { navigate } from '../router';
import { useActions } from '../store/context';
import { useLayout } from './useLayout';

/** Show a screen in the Computer view: the right panel on desktop/tablet, the Computer sheet on phones. */
export function useOpenComputer(): (screenId?: string | null) => void {
  const layout = useLayout();
  const actions = useActions();
  return useCallback(
    (screenId) => {
      actions.focusScreen(screenId ?? null, 'computer');
      if (layout === 'mobile') navigate('/computer');
    },
    [actions, layout],
  );
}
