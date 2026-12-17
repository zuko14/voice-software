import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { queryClient, router } from './router.tsx';
import '@fontsource-variable/instrument-sans/wght.css';
import '@fontsource/instrument-serif/400.css';
import './styles/tokens.css';

// Night by default; the day palette follows the device (08 section 2).
const light = matchMedia('(prefers-color-scheme: light)');
const theme = () => { document.documentElement.dataset.theme = light.matches ? 'day' : 'night'; };
theme();
light.addEventListener('change', theme);

createRoot(document.getElementById('root')!).render(
  <StrictMode><QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider></StrictMode>,
);
