import './styles/index.css'

import { mount } from 'svelte'

import Data from './data/Data.svelte'
mount(Data, { target: document.getElementById('app')! })
