Set shell = CreateObject("WScript.Shell")
code = shell.Run("node ""C:\projects\ThienLabs\scripts\drain-dispatch-queue.mjs""", 0, True)
WScript.Quit code
