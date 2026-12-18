'use strict';
'require form';
'require fs';
'require ui';
'require uci';
'require rpc';
'require view';
'require tools.widgets as widgets';

const conf = 'natmap';
const etc_path = '/etc/natmap';
const tcp_list_file = etc_path + '/tcp.list';
const udp_list_file = etc_path + '/udp.list';
const scriptDir = '/etc/natmap/custom_script';
const nattest_result_file = '/tmp/natmap-natBehavior.html';

const callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: ['name'],
	expect: { '': {} }
});

const callHostHints = rpc.declare({
	object: 'luci-rpc',
	method: 'getHostHints',
	expect: { '': {} }
});

const callGetCongestions = rpc.declare({
	object: 'luci.natmap',
	method: 'get_congestions',
	expect: { '': {} }
});

const callDownloadStunList = rpc.declare({
	object: 'luci.natmap',
	method: 'download_stun_list',
	params: ['url'],
	expect: { '': {} }
});

const callInitAction = rpc.declare({
	object: 'luci.natmap',
	method: 'setInitAction',
	params: ['action', 'instance'],
	expect: { '': {} }
});

const textPath = section_id => `${scriptDir}/${section_id}.sh`;

function getStatus() {
	const out = {};
	return callServiceList(conf)
		.then(res => res[conf].instances ?? {})
		.then(instances => Promise.all(
			Object.entries(instances)
				.filter(([, i]) => i.running && i.pid)
				.map(([k, i]) =>
					fs.trimmed(`/var/run/natmap/natmap_${i.pid}.json`)
						.then(r => {
							if (!r) return;
							out[k] = Object.assign(JSON.parse(r), { running: i.running });
						})
				)
		))
		.then(() => out);
}

function transformHostHints(family, hosts, html) {
	let choice_values = [];
	let choice_labels = {};
	let ip6addrs = {};
	let ipaddrs = {};

	for (let mac in hosts) {
		L.toArray(hosts[mac].ipaddrs || hosts[mac].ipv4).forEach((ip) => {
			ipaddrs[ip] = hosts[mac].name || mac;
		});

		L.toArray(hosts[mac].ip6addrs || hosts[mac].ipv6).forEach((ip) => {
			ip6addrs[ip] = hosts[mac].name || mac;
		});
	}

	if (!family || family == 'ipv4') {
		L.sortedKeys(ipaddrs, null, 'addr').forEach((ip) => {
			let val = ip;
			let txt = ipaddrs[ip];

			choice_values.push(val);
			choice_labels[val] = html ? E([], [ val, ' (', E('strong', {}, [txt]), ')' ]) : '%s (%s)'.format(val, txt);
		});
	}

	if (!family || family == 'ipv6') {
		L.sortedKeys(ip6addrs, null, 'addr').forEach((ip) => {
			let val = ip;
			let txt = ip6addrs[ip];

			choice_values.push(val);
			choice_labels[val] = html ? E([], [ val, ' (', E('strong', {}, [txt]), ')' ]) : '%s (%s)'.format(val, txt);
		});
	}

	return [choice_values, choice_labels];
}

function parseList(text) {
	let out = [];
	(text || '').split('\n').forEach((line) => {
		line = line.trim();
		if (line) out.push(line);
	});
	return out;
}

function renderStunWidget(section_id, option_index, cfgvalue) {
	const self = this;
	self.keylist = self.keylist || [];
	if (cfgvalue && !self.keylist.includes(cfgvalue)) self.value(cfgvalue);

	return E('div', { class: 'control-group' }, [
		form.Value.prototype.renderWidget.apply(this, arguments),
		E('button', {
			'class': 'btn cbi-button-action',
			'click': ui.createHandlerFn(self, function(section_id) {
				return callDownloadStunList(self.downloadUrl).then((res) => {
					if (!res || !res.ok)
						throw new Error(res.error + (res.http_code ? ' (HTTP ' + res.http_code + ')' : ''));

					let info = _('Server list is up to date');
					const newsrv = parseList(res.content)
						.filter((line) => line && !self.keylist.includes(line));

					if (newsrv.length > 0) {
						newsrv.forEach((srv) => self.value(srv));
						const opt = self.getUIElement(section_id);
						if (opt && typeof opt.clearChoices === 'function' && typeof opt.addChoices === 'function') {
							opt.clearChoices();
							opt.addChoices(self.keylist);
						}
						fs.write(self.listPath, res.content).catch(() => {});
						info = _('Updated server list, added %d servers').format(newsrv.length);
					}
					ui.addTimeLimitedNotification(null, E('p', info), 2000, 'info');
				}).catch((e) =>
					ui.addTimeLimitedNotification(null, E('p', _('Download failed: %s').format(e.message)), 5000, 'error')
				);
			}, section_id)
		}, _('Download Server List'))]);
}

function nattest_nodes(text, open) {
	if (!text) return '';
	const d = E('details', { open: open ? '' : null },
		E('summary', {}, _('Expand/Collapse result')));
	d.insertAdjacentHTML('beforeend',
		text.replace(/\{\{t:([^}]+)\}\}/g, (m, s) => _(s)));
	return d;
}

return view.extend({
	load: function() {
		return Promise.all([
			getStatus(),
			callHostHints(),
			fs.trimmed(tcp_list_file),
			fs.trimmed(udp_list_file),
			fs.trimmed(nattest_result_file),
			callGetCongestions().then(res => res.algorithm),
			L.resolveDefault(fs.list(etc_path + '/ddns'), []),
			L.resolveDefault(fs.stat('/usr/bin/stunclient'), null),
			uci.load(conf)
		]);
	},

	render: function([status, hosts, tcp_list, udp_list, nattest_result, congestions, scripts_ddns, has_stunclient]) {
		let m, s, o;
		m = new form.Map(conf, _('NATMap'),
			_('TCP/UDP port mapping for full cone NAT (NAT-1). See <a href="%s" target="_blank">NATMap project</a> for details.')
				.format('https://github.com/muink/luci-app-natmapt'));
		m.tabbed = true;

		s = m.section(form.TypedSection, 'global', _('Global Settings'));
		s.anonymous = true;

		o = s.option(form.Flag, 'enable', _('Enable'));
		o.default = o.disabled;
		o.rmempty = false;
		o.renderWidget = function (section_id, option_index, cfgvalue) {
			return E('div', { style: 'align-items:center;display:flex;gap:15px;' }, [
				form.Flag.prototype.renderWidget.apply(this, arguments),
				E('button', {
					'class': 'btn cbi-button-action',
					'click': ui.createHandlerFn(this, function () {
						return callInitAction('reload').then(res => {
							if (!res || !res.success)
								ui.addNotification(null, E('p', _('Reload failed')), 'error');
						})
					})
				}, _('Reload'))
			]);
		};

		o = s.option(form.Value, 'boot_delay', _('Boot delay'),
			_('Delay in seconds before starting the service.'));
		o.datatype = 'uinteger';

		o = s.option(form.Value, 'def_tcp_stun', _('Global TCP STUN server'),
			_('Available server <a href="%s" target="_blank">references</a>')
				.format('https://github.com/muink/rfc5780-stun-server/blob/master/valid_hosts_rfc5780_tcp.txt'));
		o.rmempty = false;
		o.downloadUrl = 'https://raw.githubusercontent.com/muink/rfc5780-stun-server/master/valid_hosts_rfc5780_tcp.txt';
		o.listPath = tcp_list_file;
		o.renderWidget = renderStunWidget;
		parseList(tcp_list).forEach((srv) => srv && o.value(srv));

		o = s.option(form.Value, 'def_udp_stun', _('Global UDP STUN server'),
			_('Available server <a href="%s" target="_blank">references</a>')
				.format('https://github.com/muink/rfc5780-stun-server/blob/master/valid_hosts_rfc5780.txt'));
		o.rmempty = false;
		o.downloadUrl = 'https://raw.githubusercontent.com/muink/rfc5780-stun-server/master/valid_hosts_rfc5780.txt';
		o.listPath = udp_list_file;
		o.renderWidget = renderStunWidget;
		parseList(udp_list).forEach((srv) => srv && o.value(srv));

		o = s.option(form.Value, 'def_http_server', _('Global HTTP keep-alive server'));
		o.datatype = 'or(hostname, hostport)';
		const http_servers = ['qq.com', '163.com', 'aliyun.com', 'sohu.com', 'baidu.com', 'taobao.com'];
		for (let hi = 0; hi < http_servers.length; hi++)
			o.value(http_servers[hi]);
		o.rmempty = false;

		o = s.option(form.Value, 'def_fwmark_value', _('Global fwmark value'));

		o = s.option(form.Value, 'def_tcp_interval', _('Global TCP keep-alive interval (seconds)'));
		o.datatype = 'and(uinteger, min(1))';
		o.default = 30;
		o.rmempty = false;

		o = s.option(form.Value, 'def_udp_interval', _('Global UDP keep-alive interval (seconds)'));
		o.datatype = 'and(uinteger, min(1))';
		o.default = 15;
		o.rmempty = false;

		o = s.option(form.Value, 'def_udp_stun_cycle', _('Global UDP STUN check cycle (once every n intervals)'));
		o.datatype = 'uinteger';
		o.default = 5;
		o.rmempty = false;

		o = s.option(form.Button, '_nattest', _('Check NAT Behavior'));
		o.inputtitle = _('Check');
		o.inputstyle = 'apply';
		if (!has_stunclient) {
			o.readonly = true;
			o.description = _('To check NAT Behavior you need to install <a href="%s"><b>stuntman-client</b></a> first')
				.format('https://github.com/muink/openwrt-stuntman');
		};
		o.renderWidget = function (section_id, option_index, cfgvalue) {
			return E('div', [
				form.Button.prototype.renderWidget.apply(this, arguments),
				E('div', { id: 'nattest_result', style: 'margin-top:8px;' }, nattest_nodes(nattest_result))
			]);
		};
		o.onclick = function(ev, section_id) {
			let udp_stun_host = this.section.formvalue(section_id, 'def_udp_stun') || '';
			let tcp_stun_host = this.section.formvalue(section_id, 'def_tcp_stun') || '';

			if (!udp_stun_host || !tcp_stun_host) {
				ui.addNotification(null, E('p', _('Please save settings first.')), 'warning');
				return;
			}

			return fs.exec('/etc/natmap/scripts/natcheck', [
				udp_stun_host + (udp_stun_host.match(/:\d+$/) ? '' : ':3478'),
				tcp_stun_host + (tcp_stun_host.match(/:\d+$/) ? '' : ':3478'),
				nattest_result_file])
				.then(res => {
					if (res.code !== 0 || !res.stdout)
						throw new Error(res.stderr || _('NAT check failed'));
					return res.stdout;
				})
				.then(function(text) {
					nattest_result = text;
					const lel = this.map.findElement('id', 'nattest_result');
					if (lel) {
						// lel.innerHTML = '';
						// lel.appendChild(nattest_nodes(text, true));
						lel.replaceChildren(nattest_nodes(text, true));
					}
				}.bind(this))
				.catch(e => ui.addNotification(null, E('p', e.message), 'error'));
		};

		s = m.section(form.GridSection, 'natmap', _('Service settings'));
		s.sortable  = true;
		s.addremove = true;
		s.anonymous = true;
		s.nodescriptions = true;

		s.tab('general', _('General Settings'));
		s.tab('forward', _('Forward Settings'));
		s.tab('notify', _('Notify Scripts'));
		s.tab('ddns', _('DDNS Scripts'));
		s.tab('custom', _('Custom Script'));

		o = s.taboption('general', form.Flag, 'enable', _('Enable'));
		o.default = o.disabled;
		o.rmempty = false;
		o.editable = true;

		o = s.taboption('general', form.Value, 'comment', _('Comment'));
		o.width = '12%';
		o.rmempty = false;

		o = s.taboption('general', form.ListValue, 'udp_mode', _('Protocol'));
		// o.modalonly = true;
		o.default = '0';
		o.value('0', 'TCP');
		o.value('1', 'UDP');
		o.textvalue = function(section_id) {
			const i = this.keylist.indexOf(this.cfgvalue(section_id));
			return (i >= 0) ? this.vallist[i] : '';
		};

		o = s.taboption('general', form.ListValue, 'family', _('Restrict to address family'));
		o.modalonly = true;
		o.default = 'ipv4';
		o.value('ipv4', _('IPv4'));
		o.value('ipv6', _('IPv6'));
		o.onchange = function(ev, section_id, value) {
			const opt = this.section.getUIElement(section_id, 'forward_mode');
			if (opt && value == 'ipv6') {
				opt.setValue('via');
				opt.triggerValidation();
				this.map.checkDepends();
			}
		};
		o.validate = function(section_id, value) {
			let opt = this.section.getUIElement(section_id, 'forward_target'),
				choices = transformHostHints(value, hosts, true);
			opt.clearChoices();
			opt.addChoices([
				'127.0.0.1',
				'0.0.0.0'
			],
			{
				'127.0.0.1': '127.0.0.1/::1 (<strong>%s</strong>)'.format(_('This device default Lan')),
				'0.0.0.0': '0.0.0.0/:: (<strong>%s</strong>)'.format(_('This device default Wan'))
			});
			opt.addChoices(choices[0], choices[1]);
			return true;
		};
		// o.textvalue = function(section_id) {
		// 	let cval = this.cfgvalue(section_id);
		// 	let i = this.keylist.indexOf(cval);
		// 	return this.vallist[i];
		// };

		o = s.taboption('general', widgets.DeviceSelect, 'bind_ifname', _('Interface'));
		o.modalonly = true;
		o.multiple = false;
		o.noaliases = true;
		o.nobridges = true;
		o.nocreate = false;

		o = s.taboption('general', form.Value, 'port', _('Bind port'),
			_('Note: After using <code>portrange</code>, the public ports will be opened in rotation<br />') +
			_('If you enable <b>Notify Scripts</b>, you will be bombarded with messages'));
		o.datatype = 'or(port, portrange)';
		o.rmempty = false;
		o.validate = function(section_id, value) {
			if (!/^([1-9]\d*)(-([1-9]\d*))?$/.test(value))
				return _('Expecting: %s').format(_('Non-0 port'));
			return true;
		};

		o = s.taboption('general', form.Flag, 'port_pointer', _('Randomly allocation ports'),
			_('Allocation ports randomly instead of sequentially.'));
		o.default = o.disabled;
		o.depends({ port: /^[1-9]\d*-[1-9]\d*$/ });
		o.modalonly = true;

		o = s.taboption('general', form.Flag, 'cus_enable', _('Custom server configuration'));
		o.default = o.disabled;
		o.modalonly = true;

		o = s.taboption('general', form.Value, 'interval', _('Keep-alive interval'));
		o.datatype = 'and(uinteger, min(1))';
		o.depends('cus_enable', '1');
		o.modalonly = true;

		o = s.taboption('general', form.Value, 'stun_cycle', _('STUN check cycle (once every n intervals)'),
			_('For UDP mode'));
		o.datatype = 'uinteger';
		o.depends('cus_enable', '1');
		o.modalonly = true;

		o = s.taboption('general', form.Value, 'stun_server', _('STUN server'));
		o.datatype = 'or(hostname, hostport)';
		o.depends('cus_enable', '1');
		o.modalonly = true;
		parseList(tcp_list).forEach((srv) => srv && o.value(srv));

		o = s.taboption('general', form.Value, 'http_server', _('HTTP server'), _('For TCP mode'));
		o.datatype = 'or(hostname, hostport)';
		o.depends('cus_enable', '1');
		o.modalonly = true;

		o = s.taboption('general', form.Value, 'fwmark_value', _('Fwmark value'),
			_('Mark fwmark for STUN/HTTP outbound traffic'));
		o.depends('cus_enable', '1');
		o.modalonly = true;

		o = s.taboption('forward', form.Flag, 'forward', _('Forward mode'));
		o.default = o.disabled;
		o.rmempty = false;
		o.modalonly = true;
		// o.textvalue = function(section_id) {
		// 	let cval = this.cfgvalue(section_id) || this.default;
		// 	let mode = function() {
		// 		let v = this.cfgvalue(section_id) || this.default;
		// 		let i = this.keylist.indexOf(v);
		// 		return [this.vallist[i], v];
		// 	}.call(this.section.getOption('forward_mode'));
		// 	let loopback = function() {
		// 		let v = this.cfgvalue(section_id) || this.default;
		// 		return (v == this.enabled) ? ' L' : '';
		// 	}.call(this.section.getOption('natloopback'));
		// 	return (cval == this.enabled) ? mode[0] + (mode[1] === 'dnat' ? loopback : '') : _('No');
		// };

		o = s.taboption('forward', form.ListValue, 'forward_mode', _('Forward method'),
			_('The DNAT method not support under IPv6'));
		o.value('dnat', _('Firewall DNAT'));
		o.value('via', _('Via natmap'));
		o.default = 'via';
		o.rmempty = false;
		o.retain = true;
		o.width = '20%';
		o.depends('forward', '1');
		o.modalonly = true;
		o.validate = function(section_id, value) {
			const fam = this.section.getOption('family');
			const famval = fam ? (fam.formvalue(section_id) || fam.cfgvalue(section_id)) : 'ipv4';
			if (famval == 'ipv6' && value == 'dnat')
				return _('The DNAT method not support under IPv6');
			return true;
		};

		o = s.taboption('forward', form.Flag, 'natloopback', _('NAT loopback'));
		o.default = o.enabled;
		o.retain = true;
		o.modalonly = true;
		o.depends('forward_mode', 'dnat');

		o = s.taboption('forward', form.ListValue, 'forward_congestion', _('TCP Congestion control'),
			_('For TCP mode'));
		o.value('', _('Default'));
		o.depends('forward_mode', 'via');
		for (let ci = 0; ci < congestions.length; ci++)
			o.value(congestions[ci]);
		o.modalonly = true;

		o = s.taboption('forward', form.Value, 'forward_timeout', _('Forward timeout'),
			_('Port forwarding session idle timeout in seconds'));
		o.datatype = 'and(uinteger, min(1))';
		o.placeholder = '300000';
		o.depends('forward_mode', 'via');
		o.modalonly = true;

		o = s.taboption('forward', form.Value, 'forward_target', _('Forward target'));
		o.datatype = 'or(hostname,ipaddr(1))';
		o.value('127.0.0.1', '127.0.0.1/::1 (%s)'.format(_('This device default Lan')));
		o.value('0.0.0.0', '0.0.0.0/:: (%s)'.format(_('This device default Wan')));
		o.default = '127.0.0.1';
		o.validate = function(section_id, value) {
			const isHostname = /^[a-zA-Z0-9][-a-zA-Z0-9]{0,62}(\.[a-zA-Z0-9][-a-zA-Z0-9]{0,62})*\.?$/.test(value);
			const isIp = /^[0-9]+(\.[0-9]+){3}$/.test(value);
			const fmode = this.section.getOption('forward_mode');
			const fval = fmode ? (fmode.formvalue(section_id) || fmode.cfgvalue(section_id)) : 'via';
			if (isHostname && !isIp && fval === 'dnat')
				return _('Expecting: %s').format(_('The hostname not support under DNAT mode'));
			return true;
		};
		o.rmempty = false;
		o.retain = true;
		o.depends('forward', '1');
		const host_pairs = transformHostHints(null, hosts, false);
		for (let hv = 0; hv < host_pairs[0].length; hv++) {
			const hip = host_pairs[0][hv];
			o.value(hip, host_pairs[1][hip]);
		}

		// o.textvalue = function(section_id) {
		// 	let cval = this.cfgvalue(section_id);
		// 	let i = this.keylist.indexOf(cval);
		// 	let enforward = function() {
		// 		let v = this.cfgvalue(section_id) || this.default;
		// 		return (v == this.enabled);
		// 	}.call(this.section.getOption('forward'));
		// 	return enforward ? (this.vallist[i] ?? cval) : _('No');
		// };

		o = s.taboption('forward', form.Value, 'forward_port', _('Forward target port'),
			_('Set 0 will follow Public port'));
		o.datatype = 'port';
		o.rmempty = false;
		o.retain = true;
		o.depends('forward', '1');
		o.textvalue = function(section_id) {
			let cval = this.cfgvalue(section_id) || this.default;
			let enforward = function() {
				let v = this.cfgvalue(section_id) || this.default;
				return (v == this.enabled);
			}.call(this.section.getOption('forward'));
			let refresh = function() {
				let v = this.cfgvalue(section_id) || this.default;
				return (v == this.enabled);
			}.call(this.section.getOption('refresh'));
			let cltname = function() {
				let v = this.cfgvalue(section_id) || this.default;
				let i = this.keylist.indexOf(v);
				return i >= 0 ? this.vallist[i] : v;
			}.call(this.section.getOption('clt_type'));
			return enforward ? ((cval == '0' && refresh) ? cltname : cval) : _('No');
		};

		o = s.taboption('forward', form.Flag, 'refresh', _('Refresh client'),
			_('%s set 0 will rewrite client listen port').format(_('Forward target port')));
		o.default = o.disabled;
		o.rmempty = false;
		o.retain = true;
		o.modalonly = true;

		o = s.taboption('forward', form.ListValue, 'clt_type', _('managed client'));
		o.rmempty = false;
		o.retain = true;
		o.modalonly = true;
		o.depends('refresh', '1');
		o.value('qBittorrent', 'qBittorrent');
		o.value('Transmission', 'Transmission');
		o.value('Deluge', 'Deluge');
		o.value('rTorrent', 'rTorrent');
		o.value('µTorrent', 'µTorrent');
		o.onchange = function (ev, section_id, value) {
			const lEl = this.section.getUIElement(section_id, 'comment');
			if (lEl) lEl.setValue(value);
		};

		o = s.taboption('forward', form.ListValue, 'clt_scheme', _('URI Scheme'));
		o.value('http', 'HTTP');
		o.value('https', 'HTTPS');
		o.default = 'http';
		o.rmempty = false;
		o.retain = true;
		o.modalonly = true;
		o.depends('refresh', '1');

		o = s.taboption('forward', form.Value, 'clt_web_port', _('Web UI Port'));
		o.datatype = 'and(port, min(1))';
		o.default = '8080';
		o.rmempty = false;
		o.retain = true;
		o.modalonly = true;
		o.depends('refresh', '1');

		o = s.taboption('forward', form.Value, 'api_key', _('API key'), _('If not set, leave it blank'));
		o.depends({refresh: '1', clt_type: 'qBittorrent'});
		o.modalonly = true;
		o.validate = function(section_id, value) {
			if (value && !/^qbt_[A-Za-z0-9]{28}$/.test(value))
				return _('Invalid format: must start with "qbt_" followed by 28 alphanumeric characters (32 characters total).');
			return true;
		};

		o = s.taboption('forward', form.Value, 'clt_username', _('Username'), _('If not set, leave it blank'));
		o.retain = true;
		o.modalonly = true;
		o.depends({ refresh: '1', api_key: /^$/ });
		o.depends({ refresh: '1', clt_type: /^(?!qBittorrent|Deluge)$/ });

		o = s.taboption('forward', form.Value, 'clt_password', _('Password'), _('If not set, leave it blank'));
		o.modalonly = true;
		o.depends({ refresh: '1', api_key: /^$/ });
		o.depends({ refresh: '1', clt_type: /^(?!qBittorrent$)/ });

		o = s.option(form.DummyValue, '_external_ip', _('External IP'));
		o.modalonly = false;
		o.textvalue = function(section_id) {
			let s = status[section_id];
			if (s) return s.ip;
		};

		o = s.option(form.DummyValue, '_external_port', _('External Port'));
		o.modalonly = false;
		o.textvalue = function(section_id) {
			let s = status[section_id];
			if (s) return s.port;
		};

		o = s.taboption('notify', form.Flag, 'notify_enable', _('EnNotify'));
		o.default = o.disabled;
		o.editable = true;

		o = s.taboption('notify', form.ListValue, 'notify_type', _('Notify Scripts'));
		o.description = _('Select a service to view official docs.');
		o.rmempty = false;
		o.modalonly = true;
		o.depends('notify_enable', '1');
		o.value('Pushplus', _('Pushplus'));
		o.value('Dingtalk', _('DingTalk Bot'));
		o.value('Bark', _('Bark (iOS)'));
		o.value('Feishu', _('Feishu Bot'));
		o.value('Pushover', _('Pushover'));
		o.value('Pushbullet', _('Pushbullet'));
		o.value('Telegram', _('Telegram'));
		o.value('Ntfy', _('Ntfy'));
		o.value('ServerChan', _('ServerChan'));
		o.onchange = function(ev, section_id, value) {
			const docs = {
				'ServerChan': 'https://sct.ftqq.com/',
				'Ntfy':       'https://docs.ntfy.sh/',
				'Pushover':   'https://pushover.net/api',
				'Bark':       'https://github.com/Finb/Bark',
				'Pushbullet': 'https://docs.pushbullet.com/',
				'Pushplus':   'https://www.pushplus.plus/doc/',
				'Telegram':   'https://core.telegram.org/bots/api#sendmessage',
				'Dingtalk':   'https://open.dingtalk.com/document/group/custom-robot-access',
				'Feishu':     'https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot'
			};

			const descEl = ev.target.parentNode.querySelector('.cbi-value-description');
			if (descEl && docs[value])
				descEl.innerHTML = `<a href="${docs[value]}" target="_blank"><b>${_('Official Docs')}: ${value}</b></a>`;
		};

		o = s.taboption('notify', form.Value, 'notify_tokens', _('Tokens'));
		o.modalonly = true;
		o.rmempty = false;
		o.depends('notify_enable', '1');
		o.placeholder = _('Token / Key / SendKey for the selected platform');

		o = s.taboption('notify', form.Value, 'tg_chat_id', _('Telegram Chat ID'));
		o.modalonly = true;
		o.rmempty = false;
		o.depends({'notify_enable': '1', notify_type: 'Telegram'});
		o.placeholder = '123456789 or @channelname';

		o = s.taboption('notify', form.Value, 'pushover_token', _('Pushover App Token'));
		o.modalonly = true;
		o.rmempty = false;
		o.depends({'notify_enable': '1', notify_type: 'Pushover'});
		o.placeholder = 'azGDO...';

		o = s.taboption('notify', form.Value, 'ntfy_topic', _('Ntfy Topic'));
		o.modalonly = true;
		o.rmempty = false;
		o.depends({'notify_enable': '1', notify_type: 'Ntfy'});
		o.placeholder = 'my_openwrt_topic';

		o = s.taboption('notify', form.Value, 'secret', _('Dingtalk secret'));
		o.modalonly = true;
		o.rmempty = false;
		o.depends({'notify_enable': '1', notify_type: 'Dingtalk'});

		o = s.taboption('notify', form.ListValue, 'dd_msgtype', _('Message Type'));
		o.default = 'text';
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Dingtalk'});
		o.value('text', _('Text'));
		o.value('markdown', 'Markdown');
		o.value('link', _('Link'));

		o = s.taboption('notify', form.Value, 'dd_title', _('Title'));
		o.default = 'OpenWrt NATMap';
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Dingtalk', dd_msgtype: 'markdown'});
		o.depends({'notify_enable': '1', notify_type: 'Dingtalk', dd_msgtype: 'link'});

		o = s.taboption('notify', form.Value, 'dd_message_url', _('Message URL'));
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Dingtalk', dd_msgtype: 'link'});
		o.placeholder = 'https://example.com';

		o = s.taboption('notify', form.Value, 'dd_at_mobiles', _('At Mobiles'));
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Dingtalk', dd_msgtype: 'text'});
		o.depends({'notify_enable': '1', notify_type: 'Dingtalk', dd_msgtype: 'markdown'});
		o.placeholder = '13800138000,13900139000';

		o = s.taboption('notify', form.Flag, 'dd_at_all', _('At All'));
		o.default = o.disabled;
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Dingtalk', dd_msgtype: 'text'});
		o.depends({'notify_enable': '1', notify_type: 'Dingtalk', dd_msgtype: 'markdown'});

		o = s.taboption('notify', form.Value, 'tg_message_thread_id', _('Telegram Thread ID'));
		o.datatype = 'uinteger';
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Telegram'});
		o.placeholder = '123';

		o = s.taboption('notify', form.Flag, 'tg_silent', _('Silent Notification'));
		o.default = o.disabled;
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Telegram'});

		o = s.taboption('notify', form.ListValue, 'pushover_priority', _('Priority'));
		o.default = '0';
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Pushover'});
		o.value('-2', _('Lowest (-2)'));
		o.value('-1', _('Low (-1)'));
		o.value('0', _('Normal (0)'));
		o.value('1', _('High (1)'));

		o = s.taboption('notify', form.Value, 'pushover_sound', _('Sound'));
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Pushover'});
		o.placeholder = 'pushover';

		o = s.taboption('notify', form.ListValue, 'ntfy_priority', _('Priority'));
		o.default = '3';
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Ntfy'});
		o.value('1', _('Min (1)'));
		o.value('2', _('Low (2)'));
		o.value('3', _('Default (3)'));
		o.value('4', _('High (4)'));
		o.value('5', _('Max (5)'));

		o = s.taboption('notify', form.Value, 'ntfy_tags', _('Tags'));
		o.default = 'warning';
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Ntfy'});
		o.placeholder = 'warning,port';

		o = s.taboption('notify', form.Value, 'bark_group', _('Group'));
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Bark'});
		o.placeholder = 'natmap';

		o = s.taboption('notify', form.ListValue, 'bark_level', _('Interruption Level'));
		o.default = 'active';
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Bark'});
		o.value('active', _('Active'));
		o.value('timeSensitive', _('Time Sensitive'));
		o.value('passive', _('Passive'));

		o = s.taboption('notify', form.Value, 'bark_sound', _('Sound'));
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Bark'});
		o.placeholder = 'minuet';

		o = s.taboption('notify', form.Value, 'pb_device_iden', _('Device Iden'));
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Pushbullet'});
		o.placeholder = _('Leave blank for all devices');

		o = s.taboption('notify', form.Value, 'pp_channel', _('Channel'));
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Pushplus'});
		o.placeholder = 'wechat';

		o = s.taboption('notify', form.Value, 'pp_topic', _('Topic'));
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Pushplus'});
		o.placeholder = _('Group code (optional)');

		o = s.taboption('notify', form.Value, 'sc_tags', _('Tags'));
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'ServerChan'});
		o.placeholder = 'natmap|port';

		o = s.taboption('notify', form.Value, 'feishu_secret', _('Feishu signing secret'));
		o.modalonly = true;
		o.depends({'notify_enable': '1', notify_type: 'Feishu'});
		o.placeholder = _('If not set, leave it blank');

		o = s.taboption('notify', form.Value, 'notify_custom_domain', _('Private API Domain'));
		o.datatype = 'hostname';
		o.placeholder = 'api.example.com';
		o.modalonly = true;
		o.depends('notify_enable', '1');

		o = s.taboption('notify', form.Value, 'notify_text', _('Text content'));
		o.placeholder = 'NATMap: <comment>: [<protocol>] <inner_ip>:<inner_port> -> <ip>:<port>';
		o.modalonly = true;
		o.depends('notify_enable', '1');

		o = s.taboption('ddns', form.Flag, 'ddns_enable', _('EnDDNS'));
		o.default = o.disabled;
		o.editable = true;
		o.modalonly = true;

		o = s.taboption('ddns', form.ListValue, 'ddns_script', _('DDNS Scripts'));
		o.datatype = 'file';
		o.rmempty = false;
		o.modalonly = true;
		o.retain = true;
		o.depends('ddns_enable', '1');
		scripts_ddns.forEach((script) => {
			script && o.value(etc_path + '/ddns/' + script.name, script.name);
		});

		o = s.taboption('ddns', form.DynamicList, 'ddns_tokens', _('Tokens'),
			_('The KEY required by the script above. ' +
				'See <a href="%s" target="_blank">%s</a> for the format of KEY required by each script. ' +
				'Add multiple entries here in KEY=VAL shell variable format to supply multiple KEY variables.')
			.format('https://github.com/muink/openwrt-natmapt/tree/master/files/ddns/', _('<code># All external tokens required</code> Field')));
		o.datatype = 'list(string)';
		o.placeholder = 'KEY=VAL';
		o.modalonly = true;
		o.retain = true;
		o.depends('ddns_enable', '1');

		o = s.taboption('ddns', form.Value, 'ddns_a', _('A Record FQDN'));
		o.datatype = 'hostname';
		o.placeholder = 'www.example.com';
		o.depends({ ddns_enable: '1', family: 'ipv4' });
		o.modalonly = true;
		o.retain = true;

		o = s.taboption('ddns', form.Value, 'ddns_aaaa', _('AAAA Record FQDN'));
		o.datatype = 'hostname';
		o.placeholder = 'ipv6.example.com';
		o.depends({ ddns_enable: '1', family: 'ipv6' });
		o.modalonly = true;
		o.retain = true;

		o = s.taboption('ddns', form.DummyValue, '_ddns_txt_dump', _('TXT Record'));
		o.rawhtml = false;
		o.cfgvalue = function(section_id) {
			let fqdn = uci.get(conf, section_id, 'ddns_txt');
			let cont = uci.get(conf, section_id, 'ddns_txt_content');
			return (fqdn && cont) ? (fqdn + '. <TTL> IN TXT ' + cont) : [];
		};
		o.modalonly = true;
		o.retain = true;
		o.depends({ ddns_enable: '1', ddns_txt: /[^\s]/, ddns_txt_content: /[^\s]/ });

		o = s.taboption('ddns', form.Value, 'ddns_txt', _('FQDN'));
		o.datatype = 'hostname';
		o.placeholder = 'txt.example.com';
		o.modalonly = true;
		o.retain = true;
		o.depends('ddns_enable', '1');

		o = s.taboption('ddns', form.Value, 'ddns_txt_content', _('Content'));
		o.placeholder = '"port={{port}}; target={{ip}}"';
		o.default = '"port={{port}}; target={{ip}}"';
		o.rmempty = false;
		o.depends({ ddns_txt: /[^\s]/, ddns_enable: '1' });
		o.modalonly = true;
		o.retain = true;

		o = s.taboption('ddns', form.DummyValue, '_ddns_srv_dump', _('SRV Record'));
		o.rawhtml = false;
		o.cfgvalue = function(section_id) {
			let fqdn = uci.get(conf, section_id, 'ddns_srv');
			let serv = uci.get(conf, section_id, 'ddns_srv_serv');
			let prot = uci.get(conf, section_id, 'ddns_srv_proto');
			let targ = uci.get(conf, section_id, 'ddns_srv_target') || fqdn;
			let prio = uci.get(conf, section_id, 'ddns_srv_priority');
			let weig = uci.get(conf, section_id, 'ddns_srv_weight');

			return (fqdn && serv && prot && targ && prio && weig)
				? '_' + serv + '._' + prot + '.' + fqdn + '. <TTL> IN SRV ' + prio + ' ' + weig + ' <port> ' + targ + '.'
				: [];
		};
		o.modalonly = true;
		o.depends({
			ddns_enable: '1', ddns_srv: /[^\s]/, ddns_srv_serv: /[^\s]/, ddns_srv_proto: /[^\s]/,
			ddns_srv_target: /[^\s]/, ddns_srv_priority: /[^\s]/, ddns_srv_weight: /[^\s]/
		});
		o.retain = true;

		o = s.taboption('ddns', form.Value, 'ddns_srv', _('FQDN'));
		o.datatype = 'hostname';
		o.placeholder = 'mc.example.com';
		o.modalonly = true;
		o.retain = true;
		o.depends('ddns_enable', '1');

		o = s.taboption('ddns', form.Value, 'ddns_srv_serv', _('Service'), _('Can refer to RFC8552'));
		o.value('http');
		o.value('minecraft');
		o.value('factorio');
		o.value('easytier');
		o.default = 'minecraft';
		o.rmempty = false;
		o.modalonly = true;
		o.retain = true;
		o.depends({ ddns_srv: /[^\s]/, ddns_enable: '1' });

		o = s.taboption('ddns', form.Value, 'ddns_srv_proto', _('Protocol'), _('Can refer to RFC8552'));
		o.value('tcp', _('TCP'));
		o.value('udp', _('UDP'));
		o.value('tls', _('TLS'));
		o.value('wg', _('WireGuard'));
		o.default = 'tcp';
		o.rmempty = false;
		o.modalonly = true;
		o.retain = true;
		o.depends({ ddns_srv: /[^\s]/, ddns_enable: '1' });

		o = s.taboption('ddns', form.Value, 'ddns_srv_target', _('Target'));
		o.datatype = 'hostname';
		o.placeholder = 'cdn.example.com';
		o.modalonly = true;
		o.retain = true;
		o.depends({ ddns_srv: /[^\s]/, ddns_enable: '1' });

		o = s.taboption('ddns', form.Value, 'ddns_srv_priority', _('Priority'));
		o.datatype = 'range(0, 65535)';
		o.default = 0;
		o.rmempty = false;
		o.modalonly = true;
		o.retain = true;
		o.depends({ ddns_srv: /[^\s]/, ddns_enable: '1' });

		o = s.taboption('ddns', form.Value, 'ddns_srv_weight', _('Weight'));
		o.datatype = 'range(0, 65535)';
		o.default = 65535;
		o.rmempty = false;
		o.modalonly = true;
		o.retain = true;
		o.depends({ ddns_srv: /[^\s]/, ddns_enable: '1' });

		o = s.taboption('ddns', form.DummyValue, '_ddns_https_dump', _('HTTPS Record'));
		o.rawhtml = false;
		o.cfgvalue = function(section_id) {
			let fqdn = uci.get(conf, section_id, 'ddns_https');
			let targ = uci.get(conf, section_id, 'ddns_https_target');
			let svcp = uci.get(conf, section_id, 'ddns_https_svcparams');
			let prio = uci.get(conf, section_id, 'ddns_https_priority');

			return (fqdn && targ && svcp && prio)
				? fqdn + '. <TTL> IN HTTPS ' + prio + ' ' + targ + ' ' + svcp
				: [];
		};
		o.modalonly = true;
		o.retain = true;
		o.depends({
			ddns_enable: '1', ddns_https: /[^\s]/, ddns_https_target: /[^\s]/,
			ddns_https_svcparams: /[^\s]/, ddns_https_priority: /[^\s]/
		});

		o = s.taboption('ddns', form.Value, 'ddns_https', _('FQDN'));
		o.datatype = 'hostname';
		o.placeholder = 'www.example.com';
		o.modalonly = true;
		o.retain = true;
		o.depends('ddns_enable', '1');

		o = s.taboption('ddns', form.Value, 'ddns_https_target', _('Target'));
		o.datatype = "or('.', hostname)";
		o.placeholder = '. or web.example.com';
		o.default = '.';
		o.rmempty = false;
		o.modalonly = true;
		o.retain = true;
		o.depends({ ddns_https: /[^\s]/, ddns_enable: '1' });

		o = s.taboption('ddns', form.Value, 'ddns_https_svcparams', _('SvcParams'));
		o.placeholder = 'alpn="h3,h3-29,h2,http/1.1" ipv4hint= ipv6hint= port=';
		o.default = 'alpn="h2,http/1.1"';
		o.rmempty = false;
		o.modalonly = true;
		o.retain = true;
		o.depends({ ddns_https: /[^\s]/, ddns_enable: '1' });

		o = s.taboption('ddns', form.Value, 'ddns_https_priority', _('Priority'));
		o.datatype = 'range(1, 65535)';
		o.default = 1;
		o.rmempty = false;
		o.modalonly = true;
		o.retain = true;
		o.depends({ ddns_https: /[^\s]/, ddns_enable: '1' });

		o = s.taboption('custom', form.ListValue, 'custom_script_mode', _('Script Type'));
		o.value('file', _('File'));
		o.value('text', _('Text'));
		o.modalonly = true;
		o.description = _('<code>$1</code>–<code>$6</code> are passed through from natmap: ' +
			'public IP, public port, IPv4P address, inner port, protocol and inner IP, ' +
			'also exported as <code>$ip</code>, <code>$port</code>, <code>$ip4p</code>, ' +
			'<code>$inner_port</code>, <code>$protocol</code> and <code>$inner_ip</code>. ' +
			'<code>$7</code>/<code>$SECTIONID</code> is the section ID, ' +
			'<code>$8</code>/<code>$COMMENT</code> is the comment.');

		o = s.taboption('custom', form.TextValue, '_custom_script_text', _('Custom Script'));
		o.rows = 10;
		o.monospace = true;
		o.modalonly = true;
		o.rmempty = false;
		o.depends('custom_script_mode', 'text');
		o.cfgvalue = function(section_id) {
			return fs.trimmed(textPath(section_id));
		}
		o.write = (section_id, formvalue) => {
			uci.set('natmap', section_id, 'custom_script', textPath(section_id));
			const normalize = s => s ? s.replace(/\r\n/g, '\n').replace(/\n?$/, '\n') : '';
			const content = normalize(formvalue);
			return fs.trimmed(textPath(section_id))
				.then(function(original) {
					if (content != normalize(original))
						return fs.write(textPath(section_id), content);
				});
		};
		o.remove = () => {};
		o.renderWidget = function(...args) {
			const widget = form.TextValue.prototype.renderWidget.apply(this, args);
			const ta = widget.matches('textarea') ? widget : widget.querySelector('textarea');
			const font = '13px/1.5 Menlo,Consolas,monospace';
			const gutter = E('div', { style: `font:${font};background:#252526;color:#858585;` +
				'text-align:right;padding:8px 6px 8px 10px;border-radius:4px 0 0 4px;' +
				'overflow:hidden;user-select:none;white-space:pre;box-sizing:border-box' });

			ta.style.cssText = `font:${font};background:#1e1e1e;color:#d4d4d4;caret-color:#d4d4d4;` +
				'padding:8px;border:0;border-radius:0 4px 4px 0;width:100%;height:100%;resize:none;box-sizing:border-box';
			if (widget != ta)
				widget.style.cssText = 'flex:1;min-width:0';

			let last;
			const update = () => {
				if (ta.value == last) return;
				last = ta.value;
				gutter.textContent = Array.from(
					{ length: last.split('\n').length }, (_, i) => i + 1).join('\n');
				gutter.scrollTop = ta.scrollTop;
			};

			const timer = setInterval(() =>
				ta.isConnected ? update() : clearInterval(timer), 200);
			ta.addEventListener('scroll', () => gutter.scrollTop = ta.scrollTop);
			update();

			return E('div', { style: 'display:flex;width:100%;max-width:100%;min-width:0;box-sizing:border-box;' +
				'height:211px;resize:both;overflow:hidden' }, [ gutter, widget ]);
		};

		o = s.taboption('custom', form.FileUpload, 'custom_script', _('Custom Script'));
		o.root_directory = scriptDir;
		o.enable_remove = true;
		o.enable_upload = true;
		o.directory_create = true;
		o.modalonly = true;
		o.depends('custom_script_mode', 'file');
		o.remove = function(section_id) {
			const typeOpt = this.section.getUIElement(section_id, 'custom_script_mode');
			if (typeOpt.getValue() == 'text')
				uci.set('natmap', section_id, 'custom_script', textPath(section_id));
			else
				uci.unset('natmap', section_id, 'custom_script');
		};

		o = s.option(form.Button, '_reload');
		o.inputtitle = _('Reload');
		o.inputstyle = 'apply';
		o.editable = true;
		o.modalonly = false;
		o.width = '7%';
		o.onclick = function(ev, section_id) {
			return callInitAction('reload', section_id).then(res => {
				if (!res || !res.success)
					ui.addNotification(null, E('p', _('%s Reload failed').format(section_id)), 'error');
			});
		};
		o.renderWidget = function(section_id, option_index, cfgvalue) {
			let s = status[section_id];
			this.readonly = !(s?.running);
			return form.Button.prototype.renderWidget.apply(this, arguments);
		};

		return m.render();
	}
});
