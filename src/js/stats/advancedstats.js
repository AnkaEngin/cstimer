"use strict";

var advancedStats = execMain(function(kpretty, round, kpround) {
	var div = $('<div />').css('text-align', 'center').css('font-size', '0.8em');
	var isEnable = false;

	// Persistent data store for click handlers (accessible via event delegation)
	var currentSubCounts = {};
	var currentPerSecondSolves = {};
	var currentAllSolves = [];
	var currentValidCount = 0;

	function getTimeInSeconds(timeData) {
		if (!timeData || !timeData[0] || timeData[0][0] == -1) {
			return null; // DNF
		}
		return (timeData[0][0] + timeData[0][1]) / 1000;
	}

	function formatSeconds(sec) {
		if (sec >= 60) {
			var m = Math.floor(sec / 60);
			var s = sec % 60;
			return m + ':' + (s < 10 ? '0' : '') + s;
		}
		return '' + sec;
	}

	function computeSubThresholds(minTime, maxTime) {
		var low = Math.floor(minTime);
		var high = Math.ceil(maxTime);
		var range = high - low;

		// Choose step size proportional to the range
		var step;
		if (range <= 12) {
			step = 1;
		} else if (range <= 30) {
			step = 2;
		} else if (range <= 60) {
			step = 5;
		} else if (range <= 150) {
			step = 10;
		} else if (range <= 400) {
			step = 20;
		} else {
			step = 50;
		}

		// Start from a round number at or below low, end at or above high
		var start = Math.floor(low / step) * step + step;
		var end = Math.ceil(high / step) * step;

		var thresholds = [];
		for (var t = start; t <= end; t += step) {
			thresholds.push(t);
		}

		// Ensure we have at least 3 and at most ~15 thresholds
		if (thresholds.length < 3 && step > 1) {
			// Recalculate with smaller step
			step = Math.max(1, Math.floor(step / 2));
			start = Math.floor(low / step) * step + step;
			end = Math.ceil(high / step) * step;
			thresholds = [];
			for (var t = start; t <= end; t += step) {
				thresholds.push(t);
			}
		}
		while (thresholds.length > 15) {
			// Remove every other threshold
			var filtered = [];
			for (var i = 0; i < thresholds.length; i += 2) {
				filtered.push(thresholds[i]);
			}
			thresholds = filtered;
		}

		return thresholds;
	}

	function updateAdvancedStats() {
		if (!isEnable) {
			return;
		}
		div.empty();

		var times_stats_table = stats.getTimesStatsTable();
		var timesLen = times_stats_table.timesLen;

		if (timesLen == 0) {
			div.html('<p>No solves recorded yet.</p>');
			return;
		}

		// Collect all valid times
		var allTimes = [];
		currentAllSolves = [];
		var perSecondCounts = {};
		currentPerSecondSolves = {};

		for (var i = 0; i < timesLen; i++) {
			var timeData = stats.timesAt(i);
			var timeInSeconds = getTimeInSeconds(timeData);
			if (timeInSeconds === null) {
				continue;
			}

			var solveObj = {
				index: i,
				time: timeInSeconds,
				scramble: timeData[1] || '',
				comment: timeData[2] || '',
				timestamp: timeData[3] || 0
			};
			allTimes.push(timeInSeconds);
			currentAllSolves.push(solveObj);

			var second = Math.floor(timeInSeconds);
			if (!perSecondCounts[second]) {
				perSecondCounts[second] = 0;
				currentPerSecondSolves[second] = [];
			}
			perSecondCounts[second]++;
			currentPerSecondSolves[second].push(solveObj);
		}

		currentValidCount = allTimes.length;

		if (allTimes.length == 0) {
			div.html('<p>No valid (non-DNF) solves.</p>');
			return;
		}

		var minTime = allTimes[0];
		var maxTime = allTimes[0];
		for (var i = 1; i < allTimes.length; i++) {
			if (allTimes[i] < minTime) minTime = allTimes[i];
			if (allTimes[i] > maxTime) maxTime = allTimes[i];
		}

		// Dynamic sub-X thresholds based on session data
		var subThresholds = computeSubThresholds(minTime, maxTime);
		currentSubCounts = {};
		for (var i = 0; i < subThresholds.length; i++) {
			currentSubCounts[subThresholds[i]] = [];
		}
		for (var i = 0; i < currentAllSolves.length; i++) {
			var s = currentAllSolves[i];
			for (var j = 0; j < subThresholds.length; j++) {
				if (s.time < subThresholds[j]) {
					currentSubCounts[subThresholds[j]].push(s);
				}
			}
		}

		// Build HTML
		var html = [];

		// Custom threshold input bar
		html.push('<h3>Check Sub-X</h3>');
		html.push('<div style="margin: 8px auto; max-width: 320px;">');
		html.push('<input id="customSubInput" type="number" step="0.1" min="0" placeholder="Enter time (seconds)" style="width: 120px; padding: 4px; font-size: 0.9em; text-align: center;">');
		html.push(' <span id="customSubResult" style="margin-left: 8px;"></span>');
		html.push('</div>');

		// Sub-X section
		html.push('<h3>Sub-X Counts</h3>');
		html.push('<table class="table" style="margin: 10px auto;">');
		html.push('<tr><th>Threshold</th><th>Count</th><th>Percentage</th></tr>');
		for (var i = 0; i < subThresholds.length; i++) {
			var threshold = subThresholds[i];
			var count = currentSubCounts[threshold].length;
			var percentage = timesLen > 0 ? ((count / timesLen) * 100).toFixed(2) : 0;
			html.push('<tr class="sub-row" data-sub="' + threshold + '" style="cursor: pointer;">');
			html.push('<td>Sub-' + formatSeconds(threshold) + '</td>');
			html.push('<td>' + count + '</td>');
			html.push('<td>' + percentage + '%</td>');
			html.push('</tr>');
		}
		html.push('</table>');

		// Per-second section
		html.push('<h3>Per-Second Counts</h3>');
		html.push('<table class="table" style="margin: 10px auto;">');
		html.push('<tr><th>Second</th><th>Count</th><th>Percentage</th></tr>');
		var sortedSeconds = Object.keys(perSecondCounts).map(Number).sort(function(a, b) { return a - b; });
		for (var i = 0; i < sortedSeconds.length; i++) {
			var second = sortedSeconds[i];
			var count = perSecondCounts[second];
			var percentage = timesLen > 0 ? ((count / timesLen) * 100).toFixed(2) : 0;
			html.push('<tr class="second-row" data-second="' + second + '" style="cursor: pointer;">');
			html.push('<td>' + formatSeconds(second) + 's</td>');
			html.push('<td>' + count + '</td>');
			html.push('<td>' + percentage + '%</td>');
			html.push('</tr>');
		}
		html.push('</table>');

		// WCA Ranking section
		html.push('<h3>WCA World Ranking</h3>');
		html.push('<div id="wcaComparison">');
		html.push('<button id="loadWCA" style="padding: 5px 10px; margin: 5px; cursor: pointer;">Load World Ranking</button>');
		html.push('<div id="wcaResults" style="margin-top: 10px;"></div>');
		html.push('</div>');

		div.html(html.join(''));

		// Bind custom sub input handler
		div.find('#customSubInput').on('input', function() {
			var val = parseFloat($(this).val());
			var resultSpan = div.find('#customSubResult');
			if (isNaN(val) || val <= 0) {
				resultSpan.html('');
				return;
			}
			var count = 0;
			for (var i = 0; i < currentAllSolves.length; i++) {
				if (currentAllSolves[i].time < val) {
					count++;
				}
			}
			var pct = currentValidCount > 0 ? ((count / currentValidCount) * 100).toFixed(2) : 0;
			resultSpan.html('<b>' + count + '</b> / ' + currentValidCount + ' (' + pct + '%)');
		});

		// WCA API handler
		div.find('#loadWCA').on('click', function() {
			loadWCARanking();
		});
	}

	function bindDelegation() {
		div.off('.advstats');
		div.on('click.advstats', '.sub-row', function() {
			var threshold = parseInt($(this).attr('data-sub'), 10);
			var solves = currentSubCounts[threshold];
			if (solves && solves.length > 0) {
				showSolvesList(solves, 'Sub-' + formatSeconds(threshold) + ' Solves');
			}
		});
		div.on('click.advstats', '.second-row', function() {
			var second = parseInt($(this).attr('data-second'), 10);
			var solves = currentPerSecondSolves[second];
			if (solves && solves.length > 0) {
				showSolvesList(solves, formatSeconds(second) + 's Solves (' + formatSeconds(second) + '.000 - ' + formatSeconds(second) + '.999)');
			}
		});
	}

	// #/Time/Scramble solve list. Clicking the # or Time header sorts by that column
	// (ascending first; clicking the active header again flips direction).
	// Scramble is not sortable. Default is ascending solve number.
	function sortableSolvesTable(solves) {
		var sortKey = 'index';
		var sortAsc = true;
		var table = $('<table class="table" style="width: 100%; border-collapse: collapse;">');

		function header(key, label) {
			var cls = 'sort-th';
			if (key === sortKey) {
				cls += sortAsc ? ' sort-asc' : ' sort-desc';
			}
			return '<th class="' + cls + '" data-sort="' + key + '" style="padding: 4px;"><span class="sort-label">' + label +
				'<span class="sort-ind"><span>&#9650;</span><span>&#9660;</span></span></span></th>';
		}

		function render() {
			var sorted = solves.slice().sort(function(a, b) {
				var diff = (a[sortKey] - b[sortKey]) * (sortAsc ? 1 : -1);
				return diff || a.index - b.index;
			});
			var html = [];
			html.push('<tr>' + header('index', '#') + header('time', 'Time') + '<th style="padding: 4px;">Scramble</th></tr>');
			for (var i = 0; i < sorted.length; i++) {
				var solve = sorted[i];
				html.push('<tr>');
				html.push('<td style="padding: 4px; text-align: center;">' + (solve.index + 1) + '</td>');
				html.push('<td style="padding: 4px; text-align: center;">' + kpretty(solve.time * 1000) + '</td>');
				html.push('<td style="padding: 4px; font-family: monospace; font-size: 0.8em; max-width: 250px; word-break: break-all;">' + (solve.scramble || '-') + '</td>');
				html.push('</tr>');
			}
			table.html(html.join(''));
		}

		table.on('click', '.sort-th', function() {
			var key = $(this).attr('data-sort');
			sortAsc = key === sortKey ? !sortAsc : true;
			sortKey = key;
			render();
		});
		render();
		return table;
	}

	function showSolvesList(solves, title) {
		if (!solves || solves.length == 0) {
			return;
		}
		var container = $('<div style="max-height: 400px; overflow-y: auto; padding: 10px;">');
		container.append('<h4 style="margin-top: 0;">' + title + ' (' + solves.length + ')</h4>', sortableSolvesTable(solves));
		kernel.showDialog([container, $.noop, undefined, $.noop], 'share', title);
	}

	function loadWCARanking() {
		var resultsDiv = div.find('#wcaResults');
		resultsDiv.html('<p>Loading world ranking...</p>');

		var times_stats_table = stats.getTimesStatsTable();
		var bestSingle = times_stats_table.bestTime;
		var bestAo5 = times_stats_table.bestAvg(0, 0);

		if (bestSingle < 0 && bestAo5 < 0) {
			resultsDiv.html('<p>No valid times to rank.</p>');
			return;
		}

		var singleCentiseconds = bestSingle >= 0 ? Math.round(bestSingle / 10) : null;
		var ao5Centiseconds = bestAo5 >= 0 ? Math.round(bestAo5 / 10) : null;

		var wcaBaseUrl = 'https://www.worldcubeassociation.org/api/v0/rankings/333/';
		var corsProxy = 'https://corsproxy.io/?';

		var promises = [];

		if (singleCentiseconds !== null) {
			var singleUrl = corsProxy + encodeURIComponent(wcaBaseUrl + 'single');
			promises.push($.ajax({
				url: singleUrl,
				dataType: 'json',
				timeout: 20000,
				crossDomain: true
			}).then(function(data) {
				return { type: 'single', data: data, time: singleCentiseconds };
			}, function(xhr, status, error) {
				return { type: 'single', data: null, time: singleCentiseconds, error: error };
			}));
		}

		if (ao5Centiseconds !== null) {
			var avgUrl = corsProxy + encodeURIComponent(wcaBaseUrl + 'average');
			promises.push($.ajax({
				url: avgUrl,
				dataType: 'json',
				timeout: 20000,
				crossDomain: true
			}).then(function(data) {
				return { type: 'average', data: data, time: ao5Centiseconds };
			}, function(xhr, status, error) {
				return { type: 'average', data: null, time: ao5Centiseconds, error: error };
			}));
		}

		if (promises.length === 0) {
			resultsDiv.html('<p>No valid times to rank.</p>');
			return;
		}

		$.when.apply($, promises).then(function() {
			var results = arguments.length === 1 ? [arguments[0]] : Array.prototype.slice.call(arguments);

			var html = [];
			html.push('<table class="table" style="margin: 10px auto;">');
			html.push('<tr><th style="padding: 5px;">Type</th><th style="padding: 5px;">Your Time</th><th style="padding: 5px;">World Rank</th></tr>');

			var hasData = false;
			var errors = [];

			for (var i = 0; i < results.length; i++) {
				var result = results[i];
				var rank = null;
				var timeStr = '';

				if (result.error) {
					errors.push(result.type + ': ' + result.error);
					continue;
				}

				var rankings = result.data && result.data.rankings ? result.data.rankings :
							   (Array.isArray(result.data) ? result.data : null);

				if (result.type === 'single') {
					timeStr = kpretty(bestSingle);
					if (rankings && rankings.length > 0) {
						for (var j = 0; j < rankings.length; j++) {
							var record = rankings[j];
							var recordTime = record.best || 0;
							if (result.time <= recordTime) {
								rank = record.rank || (j + 1);
								break;
							}
						}
						if (rank === null) {
							var lastRecord = rankings[rankings.length - 1];
							rank = (lastRecord.rank || rankings.length) + 1;
						}
					}
				} else if (result.type === 'average') {
					timeStr = kpretty(bestAo5);
					if (rankings && rankings.length > 0) {
						for (var j = 0; j < rankings.length; j++) {
							var record = rankings[j];
							var recordTime = record.average || 0;
							if (result.time <= recordTime) {
								rank = record.rank || (j + 1);
								break;
							}
						}
						if (rank === null) {
							var lastRecord = rankings[rankings.length - 1];
							rank = (lastRecord.rank || rankings.length) + 1;
						}
					}
				}

				if (rank !== null) {
					hasData = true;
					html.push('<tr>');
					html.push('<td style="padding: 5px;">' + (result.type === 'single' ? 'Single' : 'Average of 5') + '</td>');
					html.push('<td style="padding: 5px;">' + timeStr + '</td>');
					html.push('<td style="padding: 5px;">#' + rank.toLocaleString() + '</td>');
					html.push('</tr>');
				}
			}

			if (!hasData) {
				var errorMsg = '<tr><td colspan="3" style="padding: 5px;">';
				if (errors.length > 0) {
					errorMsg += 'Failed to load ranking data: ' + errors.join(', ');
				} else {
					errorMsg += 'Could not load world ranking. The WCA API may be unavailable or the CORS proxy may be down.';
				}
				errorMsg += '</td></tr>';
				html.push(errorMsg);
			}

			html.push('</table>');
			resultsDiv.html(html.join(''));
		}).fail(function(xhr, status, error) {
			resultsDiv.html('<p>Failed to load world ranking. Error: ' + status + ' - ' + error + '</p>');
		});
	}

	function execFunc(fdiv, signal) {
		if (!(isEnable = (fdiv != undefined))) {
			return;
		}
		if (/^scr/.exec(signal)) {
			return;
		}
		fdiv.empty().append(div);
		bindDelegation();
		updateAdvancedStats();
	}

	$(function() {
		if (typeof tools != "undefined") {
			tools.regTool('advancedstats', 'Advanced Stats', execFunc);
		}
		stats.regUtil('advancedstats', updateAdvancedStats);
	});

	return {
		update: updateAdvancedStats,
		solvesTable: sortableSolvesTable
	}
}, [kernel.pretty, kernel.round, kernel.pround]);
