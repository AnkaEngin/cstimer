"use strict";

var duplicatedTimes = execMain(function(kpretty) {
	var div = $('<div />').css('text-align', 'center').css('font-size', '0.8em');
	var isEnable = false;

	function getTimeInSeconds(timeData) {
		if (!timeData || !timeData[0] || timeData[0][0] == -1) {
			return null;
		}
		return (timeData[0][0] + timeData[0][1]) / 1000;
	}

	function getTimeMillis(timeData) {
		if (!timeData || !timeData[0] || timeData[0][0] == -1) {
			return null;
		}
		return timeData[0][0] + timeData[0][1];
	}

	function formatSeconds(sec) {
		if (sec >= 60) {
			var m = Math.floor(sec / 60);
			var s = sec % 60;
			var sStr = s.toFixed(3);
			if (s < 10) sStr = '0' + sStr;
			return m + ':' + sStr;
		}
		return sec.toFixed(3);
	}

	// Store solves by time key for click handler
	var currentGroups = {};

	function updateDuplicatedTimes() {
		if (!isEnable) {
			return;
		}
		div.empty();
		currentGroups = {};

		var times_stats_table = stats.getTimesStatsTable();
		var timesLen = times_stats_table.timesLen;

		if (timesLen == 0) {
			div.html('<p>No solves recorded yet.</p>');
			return;
		}

		// Group times by their display value (rounded to centiseconds)
		var timeMap = {};
		for (var i = 0; i < timesLen; i++) {
			var timeData = stats.timesAt(i);
			var timeInSeconds = getTimeInSeconds(timeData);
			if (timeInSeconds === null) {
				continue;
			}

			// Skip times ending in 0 at millisecond level (e.g. 13.160)
			// These are likely manually entered 2-decimal times from another timer
			var millis = getTimeMillis(timeData);
			if (millis % 10 === 0) {
				continue;
			}

			// Round to milliseconds (3 decimal places) to group duplicates
			var key = (Math.floor(timeInSeconds * 1000) / 1000).toFixed(3);
			if (!timeMap[key]) {
				timeMap[key] = [];
			}
			timeMap[key].push({
				index: i,
				time: timeInSeconds,
				scramble: timeData[1] || '',
				comment: timeData[2] || '',
				timestamp: timeData[3] || 0
			});
		}

		// Sort by count descending, then by time ascending
		var sorted = [];
		for (var key in timeMap) {
			if (timeMap[key].length >= 2) {
				sorted.push({ key: key, time: parseFloat(key), count: timeMap[key].length, solves: timeMap[key] });
			}
		}
		sorted.sort(function(a, b) {
			if (b.count !== a.count) return b.count - a.count;
			return a.time - b.time;
		});

		// Take top 10
		var top = sorted.slice(0, 10);

		if (top.length == 0) {
			div.html('<p>No duplicate times found in this session.</p>');
			return;
		}

		// Store for click handler
		for (var i = 0; i < top.length; i++) {
			currentGroups[top[i].key] = top[i].solves;
		}

		var html = [];
		html.push('<h3>Most Common Times</h3>');
		html.push('<table class="table" style="margin: 10px auto;">');
		html.push('<tr><th>Time</th><th>Count</th></tr>');

		for (var i = 0; i < top.length; i++) {
			var entry = top[i];
			var displayTime = formatSeconds(entry.time);
			html.push('<tr class="dup-row" data-key="' + entry.key + '" style="cursor: pointer;">');
			html.push('<td>' + displayTime + '</td>');
			html.push('<td>' + entry.count + '</td>');
			html.push('</tr>');
		}
		html.push('</table>');

		div.html(html.join(''));
	}

	// Event delegation for row clicks
	div.on('click', '.dup-row', function() {
		var key = $(this).attr('data-key');
		var solves = currentGroups[key];
		if (solves && solves.length > 0) {
			var displayTime = formatSeconds(parseFloat(key));
			var container = $('<div style="max-height: 400px; overflow-y: auto; padding: 10px;">');
			container.append(
				'<h4 style="margin-top: 0;">' + displayTime + ' (' + solves.length + ' solves)</h4>',
				advancedStats.solvesTable(solves)
			);
			kernel.showDialog([container, $.noop, undefined, $.noop], 'share', displayTime + ' Solves');
		}
	});

	function execFunc(fdiv, signal) {
		if (!(isEnable = (fdiv != undefined))) {
			return;
		}
		if (/^scr/.exec(signal)) {
			return;
		}
		fdiv.empty().append(div);
		updateDuplicatedTimes();
	}

	$(function() {
		if (typeof tools != "undefined") {
			tools.regTool('duplicatedtimes', 'Duplicated Times', execFunc);
		}
		stats.regUtil('duplicatedtimes', updateDuplicatedTimes);
	});

	return {
		update: updateDuplicatedTimes
	}
}, [kernel.pretty]);
