import StatusClient from './StatusClient';
import TranslationProvider from '@/components/TranslationProvider';
import { getTranslationOverrides } from '@/lib/translations-server';

export const revalidate = 0;
export const metadata = { title: 'Swish', robots: { index: false, follow: false } };

// Swish returns the donor here after the app switch (?id=<donation id>). The page shows what OUR server knows
// (callback + reconcile); nothing in the URL says whether the payment succeeded.
export default async function DoneraStatusPage({ searchParams }: { searchParams: Promise<{ id?: string | string[] }> }) {
  const { id } = await searchParams;
  const overrides = await getTranslationOverrides();
  return <TranslationProvider overrides={overrides}><StatusClient id={Array.isArray(id) ? id[0] : id} /></TranslationProvider>;
}
