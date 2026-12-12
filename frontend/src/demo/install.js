// Side-effect module: installs the mock backend as soon as it is imported.
// In demo mode (`vite --mode demo`) main.jsx imports this before anything else so no component can get a request
// out to a server that does not exist.

import { installMockApi } from './server.js'

installMockApi()
