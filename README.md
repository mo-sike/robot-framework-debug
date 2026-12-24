# Robot Framework Runner & Debugger

Run and debug Robot Framework `.robot` test files in VS Code. No dependencies besides Python and Robot Framework.

## Getting started

1. Have Python installed. If it has no Robot Framework (5.0 or newer), the extension offers to
   install it when you start a test
2. Open a folder with `.robot` files. If the wrong Python is used, set `robotDebug.python`.
3. Click beside a line number to add a breakpoint, then press **F5**. You can also use the
   icons beside each test, or the run button in the editor title.

## Features

- Breakpoints in `.robot` and `.resource` files, with conditions (`$count > 3` or
  `'${name}' == 'x'`), hit counts (`5`, `>=5`, `%5`) and log messages (`now at ${i}`)
- Step over, into and out of keywords, both user keywords and keywords written in Python
- Breakpoints in your `.py` library files, in the same debug session
- Pause, and one call stack across Robot and Python files
- Local, suite and global variables: inspect, change, watch, and hover in the editor
- Pauses where a keyword fails, before teardowns run. Failures handled by `TRY/EXCEPT`,
  `Run Keyword And Ignore Error` and similar are skipped; see *Breakpoints* in the debug view
- Fix and retry: when paused on a failed keyword, edit its line and click *Retry Failed Keyword*
  in the debug toolbar. If it passes, the test goes on. `log.html` shows both attempts and a warning
- Debug Console runs keywords while paused: `Click    id:submit` or `${x} =    Get Text    id:a`.
  It suggests keywords, named arguments and variables as you type: Tab accepts, Enter runs the line
- Stop runs teardowns and writes `log.html`; press Stop again to kill the run
- Variable values shown beside the code while paused (turn off with `debug.inlineValues`)
- Run or debug a folder from the Testing view, or by right-clicking it in the Explorer. It runs
  as one suite: setups in `__init__.robot` run once, and one `log.html` covers everything
- Testing view with results for each test, and failures shown on the line that failed
- Rerun only the failed tests, from the button at the top of the Testing view
- Tags: *Run Robot Tests by Tag* in the Command Palette, or type `@robotDebug:smoke` in the
  Testing view's filter
- Open `log.html` of the latest run from *Robot log* in the status bar
- Suggestions while typing in the editor: keywords with their arguments and documentation, named
  arguments, variables and settings. Press Ctrl+Space to see them before typing
- Hover over a keyword to see its documentation
- Warnings about keywords that do not exist, and about libraries, resource files and variable files
  that cannot be found (turn off with `robotDebug.warnings`)
- Go to Definition (Ctrl+click or F12) for keywords, also those written in Python, and for
  variables and imported files

## launch.json

Optional. All attributes except `target` can be left out:

```json
{
  "name": "Smoke tests",
  "type": "robot-debug",
  "request": "launch",
  "target": "${workspaceFolder}/tests",
  "args": ["--include", "smoke", "--variable", "BROWSER:firefox"],
  "env": { "STAGE": "test" }
}
```

Also available: `python`, `cwd`, `stopOnEntry`, `showLogMessages`, `enforceTimeouts`,
`useInitFiles`, `justMyCode`. To pass arguments to every run, use the `robotDebug.args` setting.

## Limitations

- Step Into skips installed libraries (such as SeleniumLibrary) unless `justMyCode` is false.
- Python code run in other threads or processes is not debugged.
- Warnings do not cover wrong arguments, variables that do not exist, or unused keywords.
- Keywords are only checked when all libraries and resource files of the file can be read, so that
  no warning is wrong. Files that use `Import Library` or `Import Resource` are not checked, nor are
  resource files that no suite in the workspace uses.
- Opening a `.robot` or `.resource` file imports its Python libraries in a separate process, for
  warnings, suggestions, hover and Go to Definition. If a library cannot be imported, *Robot
  Framework Debug* in the Output panel shows why. Of the `robot` options, `--pythonpath` and
  `--variable` are used, from `robotDebug.args` and launch.json.
- `[Timeout]` settings are off while debugging, unless `enforceTimeouts` is set.
- A failure in `TRY` that no `EXCEPT` matches does not pause at the failing keyword.
- Retry reads only the failed line again. Other edits, new lines above it, and changes to Python
  libraries are used in the next run.
- With Robot Framework older than 6.1, running files does not use `__init__.robot`.
- The Testing view, warnings, suggestions, hover and Go to Definition need space-separated files
  with English section headers.

## Development

`python/robot_debug` implements the Debug Adapter Protocol and runs Robot with a listener;
`src` is the VS Code part. There is no build step: open this folder and press F5.

```
python test/test_adapter.py
node --test test/parser.test.js test/setup.test.js test/source.test.js test/docs.test.js
npx @vscode/vsce package --no-dependencies
```

`test/vscode/index.js` runs inside VS Code: start `Code --extensionDevelopmentPath=<this folder>
--extensionTestsPath=<this folder>/test/vscode/index.js --user-data-dir <temp> test/fixtures` with
`ROBOT_DEBUG_TEST_PYTHON` and `ROBOT_DEBUG_TEST_OUTPUT` set. Set `ROBOT_DEBUG_TEST_BARE_PYTHON` to
a new virtual environment to also test installing Robot Framework.

## License

[MIT](LICENSE)
