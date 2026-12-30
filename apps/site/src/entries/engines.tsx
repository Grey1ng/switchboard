import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/figtree';
import '@fontsource-variable/jetbrains-mono';
import '@site/index.css';
import { EnginesPage } from '@site/pages/EnginesPage';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <EnginesPage />
  </StrictMode>,
);
