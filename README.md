# GridKit Studio

[![VS Code ≥ 1.141](https://img.shields.io/badge/VS%20Code-%E2%89%A5%201.141-007ACC?logo=visualstudiocode)](https://code.visualstudio.com/)
[![Release](https://img.shields.io/github/v/release/lukelowry/gridkit-studio?include_prereleases)](https://github.com/lukelowry/gridkit-studio/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

View and simulate [GridKit](https://github.com/ORNL/GridKit) power-system cases in VS Code.

![ACTIVSg70k with bus voltage level shown as height and color](docs/media/activsg70k.png)

[Install GridKit Studio](https://marketplace.visualstudio.com/items?itemName=lukelowery.gridkit-studio) for VS Code 1.141 or later. Requires WebGL 2.

## Explore a case

Open a `.case.json` file. Select a bus or branch to find it in the Data panel. Model shows connections and parameters. State shows initial values when the solver supplies a state file. Use **Network Mappings** to choose what to display and **Network Scales** to set the ranges.

![Bus voltages during a fault in ACTIVSg25k](docs/media/activsg25k.png)

## Run a simulation

Open a `.solver.json` file to see its network, partitions and any recorded results. Right-click the file and choose **Run DynamicSimulation** to generate new results.

Replay signals in the Monitor, export a CSV or save a video.

GridKit is included. Set `gridkitStudio.gridkitPath` to use your own installation.

![IEEE39 network and Monitor during a fault](docs/media/monitor.png)

## Author

[Luke Lowery](https://lukelowry.github.io/), PhD student in the [Birchfield Research Group](https://birchfield.engr.tamu.edu/) at Texas A&M University. [Google Scholar](https://scholar.google.com/citations?user=CTynuRMAAAAJ&hl=en), [ORCID](https://orcid.org/0009-0000-0029-3403)

## License

[MIT](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md).

Uses [GridKit](https://github.com/ORNL/GridKit) from Oak Ridge National Laboratory and cases from the [Texas A&M Electric Grid Test Case Repository](https://electricgrids.engr.tamu.edu/electric-grid-test-cases/).
