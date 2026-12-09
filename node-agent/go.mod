module nexus.local/node-agent

go 1.27

require (
	gopkg.in/yaml.v3 v3.0.1
	nexus.local/contracts v0.0.0
)

replace nexus.local/contracts => ../packages/contracts/go
