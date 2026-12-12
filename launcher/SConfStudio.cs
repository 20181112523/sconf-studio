using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

static class Launcher
{
    [STAThread]
    static void Main(string[] args)
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string server = Path.Combine(dir, "server.cjs");
        if (!File.Exists(server)) { MessageBox.Show("找不到 server.cjs", "SConf Studio"); return; }
        var psi = new ProcessStartInfo("node", "\"" + server + "\" --app")
        {
            WorkingDirectory = dir,
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden
        };
        try { Process.Start(psi); }
        catch
        {
            MessageBox.Show("未检测到 Node.js，请先安装 Node.js 18+：https://nodejs.org/", "SConf Studio");
        }
    }
}
