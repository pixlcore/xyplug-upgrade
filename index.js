#!/usr/bin/env node

// Auto Upgrade Plugin for xyOps
// Copyright (c) 2026 PixlCore LLC
// MIT License

const fs = require('fs');
const Path = require('path');
const os = require('os');

const STATE_FILE = Path.join( os.tmpdir(), 'xyops-xyplug-upgrade-state.json' );

const app = {
	finalSent: false,
	
	async run() {
		// read job from stdin
		const chunks = [];
		for await (const chunk of process.stdin) chunks.push(chunk);
		let job = this.job = JSON.parse( chunks.join('') );
		let params = this.params = this.job.params || {};
		
		// basic validation
		if (!process.env.XYOPS_API_KEY) {
			return this.fail('secret', "Missing XYOPS_API_KEY secret environment variable.");
		}
		if (job.airgap && job.airgap.enabled) {
			return this.fail('airgap', "This Plugin does not work in air-gapped mode.");
		}
		if (!params.check_conductors && !params.check_servers) {
			return this.fail('checks', "Both conductor and server checks are disabled.  Nothing to do!" );
		}
		
		// fetch information about cluster
		this.log("Fetching cluster information...");
		let { servers, masters } = await this.post( 'app/get_servers', {} );
		
		if (params.check_conductors) this.log("Conductors: " + Object.keys(masters).length);
		if (params.check_servers) this.log("Servers: " + Object.keys(servers).length);
		
		// fetch release information
		this.log("Fetching release information...");
		let { data:xyops_releases } = await this.post( 'app/get_master_releases', { verbose: true } );
		let latest_xyops_release = xyops_releases[0];
		let latest_xyops_version = latest_xyops_release.tag_name || 'v0.0.0';
		let latest_xyops_int = get_int_version( latest_xyops_version );
		if (params.check_conductors) this.log("Latest xyOps Version: " + latest_xyops_version);
		
		let { data:xysat_releases } = await this.post( 'app/get_satellite_releases', { verbose: true } );
		let latest_xysat_release = xysat_releases[0];
		let latest_xysat_version = latest_xysat_release.tag_name || 'v0.0.0';
		let latest_xysat_int = get_int_version( latest_xysat_version );
		if (params.check_servers) this.log("Latest xySat Version: " + latest_xysat_version);
		
		// construct lists of outdated servers
		let outdated_conductors = params.check_conductors ? Object.values(masters).filter( (item) => {
			if (!item.version) return false; // sanity check
			
			if (get_int_version(item.version) < latest_xyops_int) {
				this.log(`Conductor is out of date: ${item.id} (v${item.version})`);
				return true;
			}
			return false;
		} ) : [];
		
		let outdated_servers = params.check_servers ? Object.values(servers).filter( (item) => {
			if (!item.info || !item.info.satellite) return false; // sanity check
			
			if (get_int_version(item.info.satellite) < latest_xysat_int) {
				this.log(`Server is out of date: ${item.title || item.hostname} (v${item.info.satellite})`);
				return true;
			}
			return false;
		} ) : [];
		
		if (!outdated_conductors.length && !outdated_servers.length) {
			this.log(`Everything is up to date -- no actions taken.`);
			return this.sendFinal({ code: 0, description: "Everything up to date!" });
		}
		
		// only update one type of servers per run
		var do_upgrade_conductors = false;
		var do_upgrade_servers = false;
		
		if (params.do_upgrade) {
			if (outdated_conductors.length) do_upgrade_conductors = true;
			else if (outdated_servers.length) do_upgrade_servers = true;
		}
		
		// construct markdown report
		let md = '';
		
		if (outdated_conductors.length) {
			md += `\n`;
			md += `### Conductors`;
			
			md += `\n`;
			md += `A new xyOps software release (**${latest_xyops_version}**) is available for ${outdated_conductors.length} of your conductor servers:\n`;
			
			md += `\n`;
			md += `| Conductor Host ID | Hostname | OS/Arch | xyOps Version |\n`;
			md += `|-------------------|----------|---------|---------------|\n`;
			
			outdated_conductors.forEach( function(item) {
				if (!item.stats) item.stats = {};
				if (!item.stats.os) item.stats.os = { hostname: '(Unknown)', type: '(Unknown)', release: '(Unknown)', arch: '(Unknown)' };
				md += `| \`${item.id}\` | ${item.stats.os.hostname} | ${item.stats.os.type} ${item.stats.os.release} (${item.stats.os.arch}) | **v${item.version}** |\n`;
			} );
			
			if (do_upgrade_conductors) {
				md += `\nAs per instructions, these conductors will be automatically upgraded in the background.\n`;
			}
		}
		
		if (outdated_servers.length) {
			md += `\n`;
			md += `### Servers`;
			
			md += `\n`;
			md += `A new xySat software release (**${latest_xysat_version}**) is available for ${outdated_servers.length} of your worker servers:\n`;
			
			md += `\n`;
			md += `| Server ID | Custom Label | Hostname | OS/Arch | xySat Version |\n`;
			md += `|-----------|--------------|----------|---------|---------------|\n`;
			
			outdated_servers.forEach( function(item) {
				md += `| \`${item.id}\` | ${item.title || 'n/a'} | ${item.hostname} | ${item.info.os.distro} ${item.info.os.release} (${item.info.arch}) | **v${item.info.satellite}** |\n`;
			} );
			
			if (do_upgrade_servers) {
				md += `\nAs per instructions, these servers will be automatically upgraded in the background.\n`;
			}
			else if (do_upgrade_conductors) {
				md += `\nA background upgrade is already in progress for your conductors, so these worker servers will be upgraded on the next job run.\n`;
			}
		}
		
		// add release notes
		if (outdated_conductors.length) {
			md += `\n### xyOps ${latest_xyops_version} Release Notes\n`;
			md += "\n" + latest_xyops_release.html_url + "\n";
			md += "\n" + latest_xyops_release.body.replace(/\r\n/g, "\n").trim() + "\n";
		}
		if (outdated_servers.length) {
			md += `\n### xySat ${latest_xysat_version} Release Notes\n`;
			md += "\n" + latest_xysat_release.html_url + "\n";
			md += "\n" + latest_xysat_release.body.replace(/\r\n/g, "\n").trim() + "\n";
		}
		
		md = md.trim();
		
		// add markdown report to job output
		process.stdout.write( JSON.stringify({ xy: 1, markdown: {
			title: "Upgrade Report",
			content: md,
			caption: ""
		} }) + "\n" );
		
		if (params.send_email && params.email_addrs) {
			// only send one email per unique version combo
			this.loadState();
			
			let version_combo = [ latest_xyops_version, latest_xysat_version ].join('-');
			if (this.state.last_version_combo && (this.state.last_version_combo == version_combo)) {
				this.log("This version combo was emailed previously: " + version_combo + " (skipping email)");
			}
			else {
				this.log("Sending email to: " + params.email_addrs);
				await this.post('app/send_email', {
					to: params.email_addrs,
					subject: "xyOps: New Version Available",
					body: md,
					title: "New Version Available"
				});
			}
			
			this.state.last_version_combo = version_combo;
			this.saveState();
		} // send email
		
		if (do_upgrade_conductors) {
			this.log("Sending request to start background conductor upgrades...");
			await this.post('app/admin_upgrade_masters', {
				targets: outdated_conductors.map( item => item.id ),
				release: 'latest',
				stagger: params.stagger
			});
		} // do_upgrade_conductors
		
		else if (do_upgrade_servers) {
			this.log("Sending request to start background server upgrades...");
			await this.post('app/admin_upgrade_workers', {
				targets: outdated_servers.map( item => item.id ),
				release: 'latest',
				stagger: params.stagger
			});
		} // do_upgrade_servers
		
		this.log("Exiting.");
		this.sendFinal({ code: 0 });
	},
	
	log(msg) {
		console.log( msg );
	},
	
	async post(name, params) {
		// send authenticated api request and return response
		const url = this.job.base_url + '/api/' + name + '/v1';
		const opts = {
			method: "POST",
			headers: {
				'X-API-Key': process.env.XYOPS_API_KEY,
				'Content-Type': "application/json"
			},
			body: JSON.stringify(params)
		};
		
		const res = await fetch( url, opts );
		if (!res.ok) throw new Error(`HTTP error: ${res.status}`);
		
		const json = await res.json();
		return json;
	},
	
	loadState() {
		// load state from temp file
		this.state = {};
		if (fs.existsSync(STATE_FILE)) {
			try { this.state = JSON.parse( fs.readFileSync(STATE_FILE, 'utf8') ); }
			catch (e) { this.state = {}; }
		}
	},
	
	saveState() {
		// save state to temp file
		fs.writeFileSync( STATE_FILE, JSON.stringify(this.state) + "\n" );
	},
	
	sendFinal(payload) {
		// send final xywp message
		if (this.finalSent) return;
		this.finalSent = true;
		payload.xy = 1;
		process.stdout.write( JSON.stringify(payload) + "\n", () => process.exit(0));
	},
	
	fail(code, description) {
		// we ded
		this.sendFinal({ code, description });
	}
};

function get_int_version(str, pad) {
	// Joe's Fun Multi-Decimal Comparision Trick
	// Example: convert 2.5.1 to 2005001 for numerical comparison against other similar "numbers".
	if (!pad) pad = 3;
	str = String(str).replace(/[^\d\.]+/g, '');
	if (!str.match(/\./)) return parseInt(str, 10);
	
	let parts = str.split(/\./);
	let output = '';
	for (let idx = 0, len = parts.length; idx < len; idx++) {
		let part = '' + parts[idx];
		while (part.length < pad) part = '0' + part;
		output += part;
	}
	return parseInt( output.replace(/^0+/, '') || "0", 10 );
};

app.run().catch((err) => {
	console.error( err, err.stack );
	app.fail('error', err && err.message ? err.message : 'Unknown error');
});
