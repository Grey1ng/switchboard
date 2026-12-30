import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/figtree';
import '@fontsource-variable/jetbrains-mono';
import '@site/index.css';
import { QuickStartPage } from '@site/pages/QuickStartPage';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QuickStartPage />
  </StrictMode>,
);
