import { useEffect } from 'react';
import { useActions } from '../store/context';

/** Report the page title; the app shell turns it into the document title (with the unread badge). */
export function usePageTitle(title: string): void {
  const actions = useActions();
  useEffect(() => {
    actions.setUi({ pageTitle: title });
    return () => actions.setUi({ pageTitle: null });
  }, [title, actions]);
}
