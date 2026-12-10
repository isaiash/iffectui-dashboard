import { createRoot } from 'react-dom/client';
import { createElement } from 'react';
import { DashboardApp } from './app';

createRoot(document.getElementById('root')!).render(createElement(DashboardApp));
