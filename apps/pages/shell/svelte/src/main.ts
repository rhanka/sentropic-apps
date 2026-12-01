import { mount } from 'svelte';
import Reader from './Reader.svelte';
import Upload from './Upload.svelte';

document.documentElement.dataset.stTheme = 'sent-tech';
const target = document.querySelector('body');
if (target) mount(target.dataset.mode === 'artifact' ? Reader : Upload, { target });
